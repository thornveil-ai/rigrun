// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package imagegenapi provides the extracted ImageGen v1 HTTP service.
//
// Endpoints:
//
//	POST   /v1/imagegen/generate       - Generate images (SSE streaming progress)
//	GET    /v1/imagegen/models         - List available models by provider
//	GET    /v1/imagegen/providers      - Get provider status
//	PUT    /v1/imagegen/models/active  - Set active model
//	GET    /v1/imagegen/config         - Get current config
//	PUT    /v1/imagegen/config         - Update config
//	POST   /v1/imagegen/enhance-prompt - Enhance prompt via LLM
//
// SSE Events (for /generate):
//
//	imagegen_start    -> {generation_id, provider, model, prompt}
//	imagegen_progress -> {generation_id, step, total_steps, progress, preview_url}
//	imagegen_complete -> {generation_id, images, seed, duration}
//	imagegen_error    -> {generation_id, error}
package imagegenapi

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/imagegen"
	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// maxRequestBodySize is the maximum size for request bodies (1 MB).
const maxRequestBodySize = 1 << 20

// generationTimeout bounds one image generation.
//
// P0-212 -- THIS WAS A GUARANTEED FAILURE, NOT A RISK. The value was an
// inline 5*time.Minute, and http.Server.WriteTimeout is 300 seconds measured
// from the START of the request, so the transport deadline was never longer
// than this context and always started earlier. A generation that legitimately
// took four minutes was killed by the write deadline while its own context
// still considered it alive and well -- and because the handler never checked
// a write error, it went on writing into a dead connection and then returned
// as if it had succeeded.
//
// The handler now arms and rearms its write deadline (see BeginStream below),
// so THIS is the authoritative bound on a generation. Named rather than
// inline precisely so the next person changing it can see what it races.
const generationTimeout = 5 * time.Minute

// SERVICE

// Service provides ImageGen v1 HTTP handlers.
type Service struct {
	imagegenService *imagegen.Service

	// FINISH.md P0-307. THE REGISTRY WAS BUILT AND THIS DOOR WAS NEVER JOINED
	// TO IT.
	//
	// streaming.StreamRegistry, DELETE /v1/streams/{id} and the per-user cap
	// have all been live since P1-8, and this package contained zero
	// references to any of them -- so POST /v1/imagegen/generate was the one
	// long-running stream in the product that could not be stopped. Against a
	// real ComfyUI that is five minutes of a disabled button with no way out,
	// on the surface least able to absorb it.
	//
	// Optional: nil means "no registry configured", exactly as it does in
	// internal/server.beginStream, and every use below tolerates it. There is
	// deliberately no lazily created fallback -- a cap invented here would
	// differ from the operator's configured one.
	registry *streaming.StreamRegistry
}

// NewService creates a new ImageGen v1 service.
func NewService(imagegenSvc *imagegen.Service) *Service {
	return &Service{
		imagegenService: imagegenSvc,
	}
}

// WithStreamRegistry makes generations cancellable and subject to the per-user
// concurrency cap. Returns the service so it can be chained onto NewService.
//
// P0-307. A separate call rather than a second NewService parameter because
// the registry is genuinely optional -- a Service built by a test or an
// embedder has none -- and because every existing caller keeps compiling,
// which is what keeps "this door is not joined" from recurring silently at the
// next one.
func (svc *Service) WithStreamRegistry(reg *streaming.StreamRegistry) *Service {
	svc.registry = reg
	return svc
}

// RegisterRoutes registers all ImageGen v1 routes on the given mux.
func (svc *Service) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/imagegen/generate", svc.handleImageGenGenerate)
	mux.HandleFunc("GET /v1/imagegen/models", svc.handleImageGenListModels)
	mux.HandleFunc("GET /v1/imagegen/providers", svc.handleImageGenProviders)
	mux.HandleFunc("PUT /v1/imagegen/models/active", svc.handleImageGenSetActiveModel)
	mux.HandleFunc("GET /v1/imagegen/config", svc.handleImageGenGetConfig)
	mux.HandleFunc("PUT /v1/imagegen/config", svc.handleImageGenUpdateConfig)
	mux.HandleFunc("POST /v1/imagegen/enhance-prompt", svc.handleImageGenEnhancePrompt)

	mux.HandleFunc("POST /api/v1/imagegen/generate", svc.handleImageGenGenerate)
	mux.HandleFunc("GET /api/v1/imagegen/models", svc.handleImageGenListModels)
	mux.HandleFunc("GET /api/v1/imagegen/providers", svc.handleImageGenProviders)
	mux.HandleFunc("PUT /api/v1/imagegen/models/active", svc.handleImageGenSetActiveModel)
	mux.HandleFunc("GET /api/v1/imagegen/config", svc.handleImageGenGetConfig)
	mux.HandleFunc("PUT /api/v1/imagegen/config", svc.handleImageGenUpdateConfig)
	mux.HandleFunc("POST /api/v1/imagegen/enhance-prompt", svc.handleImageGenEnhancePrompt)
}

// REQUEST TYPES

// generateRequest is the JSON body for POST /v1/imagegen/generate.
type generateRequest struct {
	Prompt            string                `json:"prompt"`
	NegativePrompt    string                `json:"negative_prompt,omitempty"`
	Width             int                   `json:"width,omitempty"`
	Height            int                   `json:"height,omitempty"`
	Steps             int                   `json:"steps,omitempty"`
	CFGScale          float64               `json:"cfg_scale,omitempty"`
	Seed              int64                 `json:"seed,omitempty"`
	Sampler           string                `json:"sampler,omitempty"`
	Model             string                `json:"model,omitempty"`
	BatchSize         int                   `json:"batch_size,omitempty"`
	Provider          imagegen.ProviderType `json:"provider,omitempty"`
	SourceImagePath   string                `json:"source_image_path,omitempty"`
	DenoisingStrength float64               `json:"denoising_strength,omitempty"`
}

// HELPERS

// getService returns the imagegen service or writes an error if it is nil.
func (svc *Service) getService(w http.ResponseWriter, r *http.Request) *imagegen.Service {
	if svc.imagegenService == nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Service Unavailable",
			Status:   http.StatusServiceUnavailable,
			Detail:   "Image generation service not configured",
			Instance: r.URL.Path,
		})
		return nil
	}
	return svc.imagegenService
}

// detectClassificationFromRequest extracts classification from request headers.
// SECURITY: On parse error, default to CUI (fail-safe) — never silently
// downgrade a malformed header to UNCLASSIFIED as that could leak data.
func detectClassificationFromRequest(r *http.Request) security.ClassificationLevel {
	headerClassification := r.Header.Get("X-Classification")
	if headerClassification == "" {
		return security.ClassificationUnclassified
	}
	parsed, err := security.ParseClassification(headerClassification)
	if err != nil {
		log.Printf("CLASSIFICATION_PARSE_ERR | header=%q err=%v defaulting=CUI", headerClassification, err)
		return security.ClassificationCUI
	}
	return parsed.Level
}

// writeSSEEvent writes a named SSE event with JSON data.
//
// P0-212: it rolls the write deadline forward BEFORE writing, which is what
// keeps a long generation alive, and it now RETURNS the write error instead of
// discarding it. Discarding it is how a dead connection went unnoticed for the
// rest of a generation.
func writeSSEEvent(w http.ResponseWriter, flusher http.Flusher, event string, data interface{}) error {
	jsonData, err := json.Marshal(data)
	if err != nil {
		log.Printf("SSE_MARSHAL_ERROR | event=%s err=%v", event, err)
		return err
	}
	streaming.ExtendWriteDeadline(w)
	if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, string(jsonData)); err != nil {
		return err
	}
	flusher.Flush()
	return nil
}

// POST /v1/imagegen/generate - Generate images (SSE streaming)

func (svc *Service) handleImageGenGenerate(w http.ResponseWriter, r *http.Request) {
	igSvc := svc.getService(w, r)
	if igSvc == nil {
		return
	}

	// Classification enforcement: block SECRET+ content (NIST AC-4).
	classification := detectClassificationFromRequest(r)
	if classification >= security.ClassificationSecret {
		httputil.WriteProblem(w, httputil.ProblemAuthorizationClassificationBlock(
			"Image generation is not available for SECRET+ classified content (NIST AC-4)"))
		return
	}

	// FINISH.md P0-308: the images this produces are files in somebody's
	// storage, so the request has to name that somebody. httputil.UserID is
	// the honest form -- it reports whether an identity was present at all,
	// instead of folding absence into a placeholder that would then become a
	// directory name.
	//
	// This is a refusal BEFORE the SSE stream opens, deliberately: once the
	// headers are out, the only thing left is an imagegen_error event, and
	// "who are you" is not an error about a generation.
	userID, ok := httputil.UserID(r)
	if !ok || httputil.IsUnauthenticated(userID) {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "urn:rigrun:error:imagegen:no_owner",
			Title:    "Unauthenticated",
			Status:   http.StatusUnauthorized,
			Detail:   "Image generation writes files into your own storage, so the request must identify who is asking. Nothing was generated.",
			Instance: r.URL.Path,
		})
		return
	}

	// Limit and parse request body.
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)
	var req generateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	// Convert to internal request type.
	genReq := imagegen.GenerationRequest{
		Prompt:            req.Prompt,
		NegativePrompt:    req.NegativePrompt,
		Width:             req.Width,
		Height:            req.Height,
		Steps:             req.Steps,
		CFGScale:          req.CFGScale,
		Seed:              req.Seed,
		Sampler:           req.Sampler,
		Model:             req.Model,
		BatchSize:         req.BatchSize,
		Provider:          req.Provider,
		SourceImagePath:   req.SourceImagePath,
		DenoisingStrength: req.DenoisingStrength,
		// P0-308. From the authenticated identity, never from the body:
		// generateRequest has no UserID field and GenerationRequest.UserID is
		// `json:"-"`, so a caller cannot write into another profile's
		// namespace by asking.
		UserID: userID,
	}

	// Set up SSE streaming.
	flusher, ok := w.(http.Flusher)
	if !ok {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(fmt.Errorf("streaming not supported")))
		return
	}

	// P0-307. THE ID IS MINTED, AND THE STREAM REGISTERED, BEFORE A SINGLE
	// BYTE GOES OUT.
	//
	// Order matters for the same reason it does in handleStreamingCompletion:
	// a refusal has to be an HTTP 429 with a problem document, and after
	// WriteHeader(200) the only thing left to say it with is an SSE event on a
	// stream that already claimed success.
	genID := fmt.Sprintf("igen_%d", time.Now().UnixNano())

	genCtx, cancelRegistered := context.WithCancel(r.Context())
	defer cancelRegistered()

	if svc.registry != nil {
		if _, err := svc.registry.Register(genID, userID, nil, cancelRegistered); err != nil {
			log.Printf("IMAGEGEN_STREAM_REFUSED | user=%s active=%d max=%d id=%s",
				httputil.SanitizeLogValue(userID), svc.registry.ActiveForUser(userID),
				svc.registry.MaxPerUser(), genID)
			w.Header().Set("X-Stream-Max-Concurrent", fmt.Sprintf("%d", svc.registry.MaxPerUser()))
			httputil.WriteProblem(w, &httputil.ProblemDetails{
				Type:   "urn:rigrun:error:streaming:too_many_concurrent",
				Title:  "Too Many Concurrent Streams",
				Status: http.StatusTooManyRequests,
				// P0-307: the SAME sentence chat's cap uses. Two front doors, one
				// cap, one refusal -- see internal/streaming/refusal.go.
				Detail:   streaming.TooManyConcurrentDetail(svc.registry.MaxPerUser()),
				Instance: r.URL.Path,
			})
			return
		}
		// The client needs the id in order to cancel, and it needs it before
		// the first event -- a header, not an event.
		w.Header().Set("X-Stream-Id", genID)
		defer svc.registry.MarkComplete(genID)
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	// P0-212: take this stream off the absolute WriteTimeout, which was
	// strictly shorter than the generation it was supposed to carry. Once armed
	// and rearmed, generationTimeout is the only bound.
	streaming.BeginStream(w, "imagegen")

	// P0-307: descends from the REGISTERED context, so DELETE /v1/streams/{id}
	// and the idle reaper both reach this generation. Deriving it from
	// r.Context() -- which is what it used to do -- left the registry holding a
	// cancel function that stopped nothing.
	ctx, cancel := context.WithTimeout(genCtx, generationTimeout)
	defer cancel()

	// The heartbeat ticker writes from a different goroutine than the progress
	// callback, so every write goes through this mutex. Same mechanism and same
	// order as the chat handler: rearm, then write.
	var sseMu sync.Mutex
	emit := func(event string, data interface{}) error {
		sseMu.Lock()
		defer sseMu.Unlock()
		return writeSSEEvent(w, flusher, event, data)
	}

	// A diffusion provider can be silent for minutes: SD/ComfyUI report no
	// progress at all while a model loads, and a batch reports between images
	// rather than within one. Arming without a heartbeat would therefore make
	// things WORSE than before -- an armed 90-second window with nothing to
	// rearm it expires sooner than the 300s it replaced. The two halves are one
	// mechanism and neither ships alone.
	heartbeatDone := make(chan struct{})
	heartbeatStopped := make(chan struct{})
	go func() {
		defer close(heartbeatStopped)
		defer func() {
			if rec := recover(); rec != nil {
				log.Printf("HEARTBEAT_PANIC | stream=imagegen gen=%s recovered=%v", genID, rec)
			}
		}()
		ticker := time.NewTicker(streaming.DefaultHeartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-heartbeatDone:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				sseMu.Lock()
				streaming.ExtendWriteDeadline(w)
				_, hbErr := fmt.Fprint(w, ": heartbeat\n\n")
				if hbErr == nil {
					flusher.Flush()
				}
				sseMu.Unlock()
				if hbErr != nil {
					// The client is gone. Stop the generation rather than
					// paying a GPU for output nobody will receive.
					cancel()
					return
				}
			}
		}
	}()
	// Stop the heartbeat and WAIT for it to be gone.
	//
	// close() alone only ASKS. A ticker already inside the locked write section
	// would finish that write after this handler had returned, against a
	// ResponseWriter net/http has taken back. The chat handler drains with a
	// bare mutex lock/unlock, which is sufficient THERE because it keeps writing
	// afterwards under the same mutex; these handlers return immediately, so
	// "idle" is not enough and they wait for the goroutine to exit.
	defer func() {
		close(heartbeatDone)
		<-heartbeatStopped
	}()

	// Send start event.
	if err := emit("imagegen_start", map[string]interface{}{
		"generation_id": genID,
		"provider":      req.Provider,
		"model":         req.Model,
		"prompt":        req.Prompt,
	}); err != nil {
		log.Printf("IMAGEGEN_WRITE_ERR | gen=%s event=imagegen_start err=%v", genID, err)
		return
	}

	// Progress callback sends SSE events.
	onProgress := func(p imagegen.GenerationProgress) {
		if err := emit("imagegen_progress", map[string]interface{}{
			"generation_id": genID,
			"step":          p.Step,
			"total_steps":   p.TotalSteps,
			"progress":      p.Progress,
			"preview_url":   p.PreviewURL,
		}); err != nil {
			log.Printf("IMAGEGEN_WRITE_ERR | gen=%s event=imagegen_progress err=%v", genID, err)
			cancel()
		}
	}

	// Execute generation.
	result, err := igSvc.Generate(ctx, genReq, onProgress)
	if err != nil {
		log.Printf("IMAGEGEN_ERROR | gen=%s err=%v", genID, err)
		if werr := emit("imagegen_error", map[string]interface{}{
			"generation_id": genID,
			"error":         err.Error(),
		}); werr != nil {
			log.Printf("IMAGEGEN_WRITE_ERR | gen=%s event=imagegen_error err=%v", genID, werr)
		}
		return
	}

	// Build image response.
	imageResults := make([]map[string]interface{}, 0, len(result.Images))
	for _, img := range result.Images {
		imageResults = append(imageResults, map[string]interface{}{
			"file_id": img.FileID,
			"width":   img.Width,
			"height":  img.Height,
			"index":   img.Index,
		})
	}

	// Send completion event.
	//
	// This is the write that used to be guaranteed to fail on any generation
	// approaching the timeout: it happens LAST, and the absolute deadline had
	// already passed. The client saw progress events and then silence, with no
	// completion and no error.
	if err := emit("imagegen_complete", map[string]interface{}{
		"generation_id": genID,
		"images":        imageResults,
		"seed":          result.Seed,
		"duration":      result.Duration.Milliseconds(),
		"provider":      result.Provider,
		"model":         result.Model,
	}); err != nil {
		log.Printf("IMAGEGEN_WRITE_ERR | gen=%s event=imagegen_complete err=%v", genID, err)
	}
}

// GET /v1/imagegen/models - List available models

func (svc *Service) handleImageGenListModels(w http.ResponseWriter, r *http.Request) {
	igSvc := svc.getService(w, r)
	if igSvc == nil {
		return
	}

	models, err := igSvc.ListModels(r.Context())
	if err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Bad Gateway",
			Status:   http.StatusBadGateway,
			Detail:   "Failed to list models: " + err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	// Convert map keys to strings for JSON serialization.
	result := make(map[string][]imagegen.ModelInfo)
	for provider, modelList := range models {
		result[string(provider)] = modelList
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"models": result,
	})
}

// GET /v1/imagegen/providers - Get provider status

func (svc *Service) handleImageGenProviders(w http.ResponseWriter, r *http.Request) {
	igSvc := svc.getService(w, r)
	if igSvc == nil {
		return
	}

	statuses, err := igSvc.GetProviderStatus(r.Context())
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"providers": statuses,
	})
}

// PUT /v1/imagegen/models/active - Set active model

func (svc *Service) handleImageGenSetActiveModel(w http.ResponseWriter, r *http.Request) {
	igSvc := svc.getService(w, r)
	if igSvc == nil {
		return
	}

	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req struct {
		Provider imagegen.ProviderType `json:"provider"`
		Model    string                `json:"model"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Model == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("model", "model is required"))
		return
	}

	if req.Provider == "" {
		req.Provider = igSvc.GetConfig().DefaultProvider
	}

	if err := igSvc.SetModel(r.Context(), req.Provider, req.Model); err != nil {
		httputil.WriteProblem(w, &httputil.ProblemDetails{
			Type:     "about:blank",
			Title:    "Bad Gateway",
			Status:   http.StatusBadGateway,
			Detail:   "Failed to set model: " + err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"provider": req.Provider,
		"model":    req.Model,
		"status":   "active",
	})
}

// GET /v1/imagegen/config - Get current config

func (svc *Service) handleImageGenGetConfig(w http.ResponseWriter, r *http.Request) {
	igSvc := svc.getService(w, r)
	if igSvc == nil {
		return
	}

	cfg := igSvc.GetConfig()
	httputil.WriteJSON(w, http.StatusOK, cfg)
}

// PUT /v1/imagegen/config - Update config

func (svc *Service) handleImageGenUpdateConfig(w http.ResponseWriter, r *http.Request) {
	igSvc := svc.getService(w, r)
	if igSvc == nil {
		return
	}

	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var cfg imagegen.Config
	if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	igSvc.UpdateConfig(cfg)
	log.Printf("IMAGEGEN_CONFIG | updated config")

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"status": "updated",
		"config": igSvc.GetConfig(),
	})
}

// POST /v1/imagegen/enhance-prompt - Enhance prompt via LLM

func (svc *Service) handleImageGenEnhancePrompt(w http.ResponseWriter, r *http.Request) {
	igSvc := svc.getService(w, r)
	if igSvc == nil {
		return
	}

	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req struct {
		Prompt string `json:"prompt"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	if req.Prompt == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("prompt", "prompt is required"))
		return
	}

	enhanced, err := igSvc.EnhancePrompt(r.Context(), req.Prompt, "")
	if err != nil {
		log.Printf("IMAGEGEN_ENHANCE_ERR | err=%v (falling back to original)", err)
		// Return original prompt on error — non-fatal.
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"original": req.Prompt,
			"enhanced": req.Prompt,
			"error":    err.Error(),
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"original": req.Prompt,
		"enhanced": enhanced,
	})
}
