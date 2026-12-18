// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package elite provides the extracted Elite-mode HTTP service, including
// model pool management, feedback/correction, dataset building, training
// jobs and evaluation runs.
//
// P3-127: A/B testing was here and is gone. Not because the endpoints were
// missing -- all three were implemented and routed -- but because nothing
// upstream ever called the two functions that would have made them mean
// anything. training.ABManager.SelectModel, which picks A or B for a request,
// and RecordFeedback, which scores the answer, had ZERO callers repo-wide: no
// chat path consulted the manager, so no traffic was ever split and both
// counters stayed at zero for the life of the test. Promote() then compared two
// zero win rates, took its else branch, and returned Model A -- every time,
// regardless of the models -- while promoting it precisely nowhere: no default
// model changed, no pool was told, nothing was persisted, and the history was
// in-memory and lost on restart.
//
// The panel completed the illusion by rendering `(win_rate ?? 0) * 100` as
// "Win Rate: 0.0%" for NO DATA and colouring the winner with `>=`, so Model A
// was painted green as the winner at zero requests. Configure a test, watch
// both counters sit at zero, press Promote Winner, and be told Model A won.
//
// Wiring it is a feature, not a fix: it needs the manager threaded into the
// chat completion path, per-response model attribution carried through to the
// feedback endpoint, a promotion target that can actually change the default
// model, and persistence. Shipping the facade in the meantime is worse than
// shipping nothing, which is the same call made about EvaluationPanel.
package elite

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"sync"

	"github.com/thornveil-ai/rigrun/internal/feedback"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/modelpool"
	"github.com/thornveil-ai/rigrun/internal/training"
)

// maxRequestBodySize is the maximum size for request bodies (1 MB).
const maxRequestBodySize = 1 << 20

// IN-MEMORY FEEDBACK STORE

// feedbackEntry holds the rating for a single message.
type feedbackEntry struct {
	ConversationID string  `json:"conversation_id"`
	MessageID      string  `json:"message_id"`
	Rating         *string `json:"rating"` // "positive", "negative", or null (cleared)
}

// Package-level in-memory feedback data. Provides fast reads for non-Elite
// deployments; Elite deployments also persist to SQLite via feedback.Store.
var (
	feedbackData  = make(map[string]*feedbackEntry)
	feedbackMutex sync.RWMutex
)

// SERVICE

// Service provides Elite-mode HTTP handlers for model management, feedback,
// dataset building, training, and evaluation.
type Service struct {
	mu             sync.RWMutex
	modelPool      *modelpool.Pool
	orchestrator   *modelpool.Orchestrator
	feedbackStore  *feedback.Store
	datasetBuilder *training.DatasetBuilder
	trainer        *training.Trainer
	evaluator      *training.Evaluator
}

// NewService creates a new Elite service. Any dependency may be nil; handlers
// will return appropriate "not available" responses when their dependency is
// missing.
func NewService(
	pool *modelpool.Pool,
	fbStore *feedback.Store,
	builder *training.DatasetBuilder,
	trainer *training.Trainer,
	evaluator *training.Evaluator,
) *Service {
	var orch *modelpool.Orchestrator
	if pool != nil {
		orch = modelpool.NewOrchestrator(pool)
	}
	return &Service{
		modelPool:      pool,
		orchestrator:   orch,
		feedbackStore:  fbStore,
		datasetBuilder: builder,
		trainer:        trainer,
		evaluator:      evaluator,
	}
}

// RegisterRoutes registers all Elite-mode routes on the given mux.
func (svc *Service) RegisterRoutes(mux *http.ServeMux) {
	// Shared GPU/training/dataset mutations and cross-user feedback reads require admin
	// scope or role (cmd/serve/main.go:1438 provisions local-owner with role "admin").
	adminGate := httputil.RequireScopeOrAdmin("admin")

	// Conversation-scoped feedback & correction
	mux.HandleFunc("POST /api/v1/conversations/{id}/messages/{msgId}/feedback", svc.handleMessageFeedback)
	mux.HandleFunc("POST /api/v1/conversations/{id}/messages/{msgId}/correction", svc.handleMessageCorrection)

	// Model pool management
	mux.HandleFunc("GET /api/v1/elite/models", svc.handleEliteModels)
	mux.HandleFunc("GET /api/v1/elite/vram", svc.handleEliteVRAM)
	mux.Handle("POST /api/v1/elite/models/load", adminGate(http.HandlerFunc(svc.handleEliteLoadModel)))
	mux.Handle("POST /api/v1/elite/models/evict", adminGate(http.HandlerFunc(svc.handleEliteEvictModel)))

	// Feedback pipeline (list & trainable return cross-user rows; stats is aggregate only)
	mux.HandleFunc("GET /api/v1/elite/feedback/stats", svc.handleEliteFeedbackStats)
	mux.Handle("GET /api/v1/elite/feedback", adminGate(http.HandlerFunc(svc.handleEliteFeedbackList)))
	mux.Handle("GET /api/v1/elite/feedback/trainable", adminGate(http.HandlerFunc(svc.handleEliteTrainableList)))

	// Dataset
	mux.Handle("POST /api/v1/elite/dataset/build", adminGate(http.HandlerFunc(svc.handleEliteDatasetBuild)))
	mux.HandleFunc("GET /api/v1/elite/dataset/status", svc.handleEliteDatasetStatus)
	mux.Handle("GET /api/v1/elite/dataset/preview", adminGate(http.HandlerFunc(svc.handleEliteDatasetPreview)))
	mux.Handle("POST /api/v1/elite/dataset/export", adminGate(http.HandlerFunc(svc.handleEliteDatasetExport)))

	// Training jobs
	mux.Handle("POST /api/v1/elite/training/start", adminGate(http.HandlerFunc(svc.handleEliteTrainingStart)))
	mux.HandleFunc("GET /api/v1/elite/training/status", svc.handleEliteTrainingStatus)
	mux.Handle("POST /api/v1/elite/training/cancel", adminGate(http.HandlerFunc(svc.handleEliteTrainingCancel)))
	mux.HandleFunc("GET /api/v1/elite/training/history", svc.handleEliteTrainingHistory)
	mux.Handle("POST /api/v1/elite/training/simpo", adminGate(http.HandlerFunc(svc.handleStartSimPO)))
	mux.Handle("POST /api/v1/elite/training/grpo", adminGate(http.HandlerFunc(svc.handleStartGRPO)))
	mux.Handle("POST /api/v1/elite/training/sapo", adminGate(http.HandlerFunc(svc.handleStartSAPO)))
	mux.HandleFunc("GET /api/v1/elite/training/modes", svc.handleTrainingModes)

	// Mode orchestration
	mux.HandleFunc("GET /api/v1/elite/mode", svc.handleModeGet)
	mux.Handle("POST /api/v1/elite/mode/switch", adminGate(http.HandlerFunc(svc.handleModeSwitch)))

	// Stubs for future features
	mux.HandleFunc("GET /api/v1/elite/reward/scores", svc.handleRewardScores)
	mux.HandleFunc("POST /api/v1/elite/rag/ingest", svc.handleRAGIngest)

	// Evaluation
	mux.Handle("POST /api/v1/elite/eval/run", adminGate(http.HandlerFunc(svc.handleEliteEvalRun)))
	mux.HandleFunc("GET /api/v1/elite/eval/results", svc.handleEliteEvalResults)
}

// REQUEST TYPES

// feedbackRequest matches the JSON body sent by the frontend.
type feedbackRequest struct {
	Rating *string `json:"rating"` // "positive" | "negative" | null
}

// correctionRequest is the JSON body for submitting a correction.
type correctionRequest struct {
	Correction string `json:"correction"`
}

// MODEL POOL HANDLERS

// handleEliteModels returns loaded models with VRAM usage.
// GET /api/v1/elite/models
func (svc *Service) handleEliteModels(w http.ResponseWriter, r *http.Request) {
	if svc.modelPool == nil || !svc.modelPool.IsEnabled() {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
			"message": "Elite mode is not enabled",
		})
		return
	}

	status, err := svc.modelPool.Status(r.Context())
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, status)
}

// handleEliteVRAM returns VRAM usage breakdown.
// GET /api/v1/elite/vram
func (svc *Service) handleEliteVRAM(w http.ResponseWriter, r *http.Request) {
	if svc.modelPool == nil || !svc.modelPool.IsEnabled() {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
		})
		return
	}

	status, err := svc.modelPool.Status(r.Context())
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"total_vram_mb":    status.TotalVRAMMB,
		"used_vram_mb":     status.UsedVRAMMB,
		"free_vram_mb":     status.FreeMB,
		"reserved_vram_mb": status.ReservedMB,
		"model_count":      len(status.Models),
	})
}

// handleEliteLoadModel loads a model into VRAM.
// POST /api/v1/elite/models/load
// Body: {"model": "gemma4:31b"}
func (svc *Service) handleEliteLoadModel(w http.ResponseWriter, r *http.Request) {
	if svc.modelPool == nil || !svc.modelPool.IsEnabled() {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Elite mode is not enabled"))
		return
	}

	var req struct {
		Model string `json:"model"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}
	if req.Model == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("model", "model name is required"))
		return
	}

	if err := svc.modelPool.EnsureLoaded(r.Context(), req.Model); err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"status": "loaded",
		"model":  req.Model,
	})
}

// handleEliteEvictModel evicts a model from VRAM.
// POST /api/v1/elite/models/evict
// Body: {"model": "gemma4:31b"}
func (svc *Service) handleEliteEvictModel(w http.ResponseWriter, r *http.Request) {
	if svc.modelPool == nil || !svc.modelPool.IsEnabled() {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Elite mode is not enabled"))
		return
	}

	var req struct {
		Model string `json:"model"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}
	if req.Model == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("model", "model name is required"))
		return
	}

	if err := svc.modelPool.Evict(r.Context(), req.Model); err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"status": "evicted",
		"model":  req.Model,
	})
}

// FEEDBACK & CORRECTION HANDLERS

// handleMessageFeedback stores or clears feedback for a specific message.
//
//	POST /api/v1/conversations/{id}/messages/{msgId}/feedback
//	Body: {"rating": "positive"} or {"rating": "negative"} or {"rating": null}
func (svc *Service) handleMessageFeedback(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")

	if convID == "" || msgID == "" {
		httputil.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"error": "conversation id and message id are required",
		})
		return
	}

	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req feedbackRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"error": "invalid request body",
		})
		return
	}

	// Validate rating value: must be "positive", "negative", or null (to clear).
	if req.Rating != nil && *req.Rating != "positive" && *req.Rating != "negative" {
		httputil.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"error": "rating must be 'positive', 'negative', or null",
		})
		return
	}

	feedbackMutex.Lock()
	if req.Rating == nil {
		// Clear feedback
		delete(feedbackData, msgID)
	} else {
		// Cap size to prevent unbounded growth (evict one arbitrary entry).
		if len(feedbackData) > 10000 {
			for k := range feedbackData {
				delete(feedbackData, k)
				break
			}
		}
		feedbackData[msgID] = &feedbackEntry{
			ConversationID: convID,
			MessageID:      msgID,
			Rating:         req.Rating,
		}
	}
	feedbackMutex.Unlock()

	// Persist to SQLite if feedback store is available (Elite mode).
	svc.mu.RLock()
	fbStore := svc.feedbackStore
	svc.mu.RUnlock()

	if fbStore != nil {
		if req.Rating == nil {
			_ = fbStore.DeleteFeedback(r.Context(), msgID)
		} else {
			_ = fbStore.SaveFeedback(r.Context(), convID, msgID, *req.Rating, "", "", "")
		}
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]string{
		"status":     "ok",
		"message_id": msgID,
	})
}

// handleMessageCorrection stores a user's preferred response for a message.
// This is used when the user clicks thumbs-down and provides a better answer.
//
//	POST /api/v1/conversations/{id}/messages/{msgId}/correction
//	Body: {"correction": "The correct answer is..."}
func (svc *Service) handleMessageCorrection(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")

	if convID == "" || msgID == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("id", "conversation id and message id are required"))
		return
	}

	svc.mu.RLock()
	fbStore := svc.feedbackStore
	svc.mu.RUnlock()

	if fbStore == nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Feedback store is not available"))
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodySize)

	var req correctionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}
	if req.Correction == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("correction", "correction text is required"))
		return
	}

	if err := fbStore.SaveCorrection(r.Context(), convID, msgID, req.Correction); err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]string{
		"status":     "ok",
		"message_id": msgID,
	})
}

// ELITE FEEDBACK API (training pipeline endpoints)

// handleEliteFeedbackStats returns aggregate feedback statistics.
// GET /api/v1/elite/feedback/stats
func (svc *Service) handleEliteFeedbackStats(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	fbStore := svc.feedbackStore
	svc.mu.RUnlock()

	if fbStore == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
			"message": "Feedback store is not available",
		})
		return
	}

	stats, err := fbStore.Stats(r.Context())
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, stats)
}

// handleEliteFeedbackList returns paginated feedback entries.
// GET /api/v1/elite/feedback?rating=positive&limit=50&offset=0
func (svc *Service) handleEliteFeedbackList(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	fbStore := svc.feedbackStore
	svc.mu.RUnlock()

	if fbStore == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
		})
		return
	}

	rating := r.URL.Query().Get("rating")
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))

	entries, err := fbStore.ListFeedback(r.Context(), rating, limit, offset)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"entries": entries,
		"count":   len(entries),
	})
}

// handleEliteTrainableList returns entries suitable for training data.
// GET /api/v1/elite/feedback/trainable?limit=500&offset=0
func (svc *Service) handleEliteTrainableList(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	fbStore := svc.feedbackStore
	svc.mu.RUnlock()

	if fbStore == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
		})
		return
	}

	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))

	entries, err := fbStore.ListTrainable(r.Context(), limit, offset)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"entries": entries,
		"count":   len(entries),
	})
}

// DATASET HANDLERS

// handleEliteDatasetBuild triggers a dataset build from all sources.
// POST /api/v1/elite/dataset/build
func (svc *Service) handleEliteDatasetBuild(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	builder := svc.datasetBuilder
	svc.mu.RUnlock()

	if builder == nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Dataset builder is not available"))
		return
	}

	status, err := builder.Build(r.Context())
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, status)
}

// handleEliteDatasetStatus returns the status of the last build.
// GET /api/v1/elite/dataset/status
func (svc *Service) handleEliteDatasetStatus(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	builder := svc.datasetBuilder
	svc.mu.RUnlock()

	if builder == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
			"message": "Dataset builder is not available",
		})
		return
	}

	status := builder.LastBuild()
	if status == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"status":  "none",
			"message": "No build has been run yet",
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, status)
}

// handleEliteDatasetPreview returns a paginated preview of dataset entries.
// GET /api/v1/elite/dataset/preview?offset=0&limit=20
func (svc *Service) handleEliteDatasetPreview(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	builder := svc.datasetBuilder
	svc.mu.RUnlock()

	if builder == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
		})
		return
	}

	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 {
		limit = 20
	}

	page := builder.EntriesPage(offset, limit)
	total := len(builder.Entries())

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"entries": page,
		"total":   total,
		"offset":  offset,
		"limit":   limit,
	})
}

// handleEliteDatasetExport exports the dataset in the requested format.
// POST /api/v1/elite/dataset/export
// Body: {"format": "alpaca"} (or "sharegpt", "openai")
func (svc *Service) handleEliteDatasetExport(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	builder := svc.datasetBuilder
	svc.mu.RUnlock()

	if builder == nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Dataset builder is not available"))
		return
	}

	var req struct {
		Format string `json:"format"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	format := training.ExportFormat(req.Format)
	switch format {
	case training.FormatAlpaca, training.FormatShareGPT, training.FormatOpenAI:
		// valid
	default:
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("format", "must be 'alpaca', 'sharegpt', or 'openai'"))
		return
	}

	entries := builder.Entries()
	if len(entries) == 0 {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("dataset", "No dataset entries. Run a build first."))
		return
	}

	w.Header().Set("Content-Type", "application/jsonl")
	w.Header().Set("Content-Disposition", "attachment; filename=rigrun-dataset.jsonl")
	w.WriteHeader(http.StatusOK)

	if err := training.Export(entries, format, w); err != nil {
		// Can't send error status after headers -- just log
		log.Printf("DATASET_EXPORT_ERR | format=%s error=%v", format, err)
	}
}

// TRAINING JOB HANDLERS

// handleEliteTrainingStart starts a new fine-tuning job.
// POST /api/v1/elite/training/start
// Body: TrainingConfig (optional -- uses defaults if empty)
func (svc *Service) handleEliteTrainingStart(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	trainer := svc.trainer
	svc.mu.RUnlock()

	if trainer == nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Trainer is not available"))
		return
	}

	config := training.DefaultTrainingConfig()
	// Allow partial override from request body
	if r.Body != nil && r.ContentLength > 0 {
		if err := json.NewDecoder(r.Body).Decode(&config); err != nil {
			httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
			return
		}
	}

	// Validate loss_type, base_model, output_model, and quantize at the HTTP
	// boundary so bad client parameters answer 400 naming the offending field
	// before Trainer.StartJob's defense-in-depth gate runs.
	if field, err := training.ValidateTrainingConfigField(config); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter(field, err.Error()))
		return
	}

	// WithoutCancel: a training job outlives the request that started it. See
	// the note on the evaluation goroutine above.
	job, err := trainer.StartJob(context.WithoutCancel(r.Context()), config)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusAccepted, job)
}

// handleEliteTrainingStatus returns the status of the active training job.
// GET /api/v1/elite/training/status
func (svc *Service) handleEliteTrainingStatus(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	trainer := svc.trainer
	svc.mu.RUnlock()

	if trainer == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
			"message": "Trainer is not available",
		})
		return
	}

	job := trainer.ActiveJob()
	if job == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"status":  "idle",
			"message": "No active training job",
		})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, job)
}

// handleEliteTrainingCancel cancels the active training job.
// POST /api/v1/elite/training/cancel
func (svc *Service) handleEliteTrainingCancel(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	trainer := svc.trainer
	svc.mu.RUnlock()

	if trainer == nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Trainer is not available"))
		return
	}

	if err := trainer.CancelJob(); err != nil {
		// "no active job" and "already cancelling" are both the CLIENT asking
		// for something that does not apply, not the server failing. They
		// answered 500 through ProblemServerInternal, which masks the detail
		// and told the operator nothing.
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("training", err.Error()))
		return
	}

	// "cancelling", not "cancelled". The context has been cancelled and the
	// Python process is being torn down, but the pipeline has not unwound yet
	// and the job still owns the GPU -- which is exactly why the start guard is
	// still held. Reporting a terminal state here is the same lie the old
	// CancelJob told when it wrote "failed" into a job that was still running;
	// poll /elite/training/status for the terminal one.
	status := training.StatusCancelling
	if job := trainer.ActiveJob(); job != nil {
		status = job.Status
	}
	httputil.WriteJSON(w, http.StatusOK, map[string]string{
		"status": status,
	})
}

// handleEliteTrainingHistory returns past training jobs.
// GET /api/v1/elite/training/history
func (svc *Service) handleEliteTrainingHistory(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	trainer := svc.trainer
	svc.mu.RUnlock()

	if trainer == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
		})
		return
	}

	history := trainer.JobHistory()
	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"jobs":  history,
		"count": len(history),
	})
}

// EVALUATION HANDLERS

// handleEliteEvalRun starts an evaluation run for a model.
// POST /api/v1/elite/eval/run
// Body: {"model": "gemma4:26b", "model_size_b": 14}
func (svc *Service) handleEliteEvalRun(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	evaluator := svc.evaluator
	svc.mu.RUnlock()

	if evaluator == nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Evaluator is not available"))
		return
	}

	var req struct {
		Model      string `json:"model"`
		ModelSizeB int    `json:"model_size_b"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}
	if req.Model == "" {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("model", "model is required"))
		return
	}
	if req.ModelSizeB <= 0 {
		req.ModelSizeB = 8 // default
	}

	if evaluator.IsRunning() {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("eval", "An evaluation is already running"))
		return
	}

	// Run in background.
	//
	// WithoutCancel, not r.Context(): the request context is cancelled the
	// instant the 202 is written, and RunEvaluation checks ctx.Err() at the
	// top of its loop — so this goroutine died immediately on every install,
	// every time, and the endpoint answered "no results" forever. The desktop
	// EvaluationPanel was deleted because of it. The request's values (audit
	// identity) still travel with the run; only its lifetime is detached.
	//
	// Third instance of this exact shape found today: Code Mode had it in
	// handleCodeModeAction, and StartJob below had it twice.
	evalCtx := context.WithoutCancel(r.Context())
	go func() {
		evaluator.RunEvaluation(evalCtx, req.Model, req.ModelSizeB)
	}()

	httputil.WriteJSON(w, http.StatusAccepted, map[string]interface{}{
		"status":  "started",
		"model":   req.Model,
		"prompts": evaluator.PromptCount(),
	})
}

// handleEliteEvalResults returns evaluation results.
// GET /api/v1/elite/eval/results
func (svc *Service) handleEliteEvalResults(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	evaluator := svc.evaluator
	svc.mu.RUnlock()

	if evaluator == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
			"enabled": false,
		})
		return
	}

	results := evaluator.Results()
	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"running": evaluator.IsRunning(),
		"results": results,
	})
}

// MULTI-MODE TRAINING HANDLERS

// handleStartSimPO starts a SimPO preference optimization training job.
// POST /api/v1/elite/training/simpo
// Body: TrainingConfig (optional -- uses defaults with LossType=simpo)
func (svc *Service) handleStartSimPO(w http.ResponseWriter, r *http.Request) {
	svc.startTrainingWithMode(w, r, training.LossSimPO)
}

// handleStartGRPO starts a GRPO reinforcement learning training job.
// POST /api/v1/elite/training/grpo
// Body: TrainingConfig (optional -- uses defaults with LossType=grpo)
func (svc *Service) handleStartGRPO(w http.ResponseWriter, r *http.Request) {
	svc.startTrainingWithMode(w, r, training.LossGRPO)
}

// handleStartSAPO starts a SAPO self-play alignment training job.
// POST /api/v1/elite/training/sapo
// Body: TrainingConfig (optional -- uses defaults with LossType=sapo)
//
// P3-128: this route did not exist. SAPO was advertised by
// GET /elite/training/modes with its own name, description and dataset shape,
// was selectable in the desktop panel, and the panel had nowhere to send it --
// so it posted to /training/grpo carrying {"loss_type":"sapo"}, which
// startTrainingWithMode overwrote immediately after decoding. The generator has
// always known the difference (LOSS_TYPE = "sapo" vs "grpo" in the emitted
// GRPOConfig); the substitution happened here, silently, and the panel showed
// no loss type, so a 202 was the only thing the operator ever saw.
func (svc *Service) handleStartSAPO(w http.ResponseWriter, r *http.Request) {
	svc.startTrainingWithMode(w, r, training.LossSAPO)
}

// startTrainingWithMode is the shared logic for mode-specific training endpoints.
//
// Forcing config.LossType to the endpoint's mode is correct and stays: a POST to
// /training/grpo runs GRPO, and a body claiming otherwise is not a second way to
// pick an algorithm. What was wrong was having no route for a mode the product
// offered. Every advertised mode now has one, so the force-assign can no longer
// be the thing that discards a real choice -- and /training/start remains the
// route that honours loss_type from the body, validated by Trainer.StartJob.
func (svc *Service) startTrainingWithMode(w http.ResponseWriter, r *http.Request, mode training.LossType) {
	svc.mu.RLock()
	trainer := svc.trainer
	svc.mu.RUnlock()

	if trainer == nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Trainer is not available"))
		return
	}

	config := training.DefaultTrainingConfig()
	config.LossType = mode

	// Allow partial override from request body
	if r.Body != nil && r.ContentLength > 0 {
		if err := json.NewDecoder(r.Body).Decode(&config); err != nil {
			httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
			return
		}
		// Force the loss type to match the endpoint
		config.LossType = mode
	}

	if field, err := training.ValidateTrainingConfigField(config); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter(field, err.Error()))
		return
	}

	// WithoutCancel: a training job outlives the request that started it. See
	// the note on the evaluation goroutine above.
	job, err := trainer.StartJob(context.WithoutCancel(r.Context()), config)
	if err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusAccepted, job)
}

// handleTrainingModes returns available training modes and their descriptions.
// GET /api/v1/elite/training/modes
func (svc *Service) handleTrainingModes(w http.ResponseWriter, _ *http.Request) {
	modes := []map[string]interface{}{
		{
			"id":          "sft",
			"name":        "Supervised Fine-Tuning",
			"description": "Standard instruction-tuning with LoRA. Best for initial training from feedback data.",
			"dataset":     "instruction/response pairs (OpenAI format)",
		},
		{
			"id":          "simpo",
			"name":        "SimPO (Simple Preference Optimization)",
			"description": "Preference-based alignment without a reference model. Requires chosen/rejected pairs.",
			"dataset":     "preference pairs (prompt + chosen + rejected)",
		},
		{
			"id":          "grpo",
			"name":        "GRPO (Group Relative Policy Optimization)",
			"description": "Reinforcement learning with group-based advantage estimation. Uses a reward function.",
			"dataset":     "prompts only (model generates completions)",
		},
		{
			"id":          "sapo",
			"name":        "SAPO (Self-play Alignment from Preference Optimization)",
			"description": "GRPO variant with self-play alignment. Uses loss_type='sapo' in GRPOTrainer.",
			"dataset":     "prompts only (model generates completions)",
		},
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"modes":   modes,
		"default": "sft",
	})
}

// MODE ORCHESTRATION HANDLERS

// handleModeGet reports the mode the orchestrator is ACTUALLY in.
// GET /api/v1/elite/mode
//
// FINISH.md P3-130(4). There was no GET. The desktop's System Mode panel
// declared `systemMode: 'chat'` as its initial state and only ever changed it
// after a successful switch, so the panel asserted "Serving models -- ready
// for chat" every time it opened -- including when the backend had been left
// in train mode and the window was reloaded. An assertion nothing had read.
//
// `mode` is the orchestrator's own answer. When there IS no orchestrator the
// response says so rather than defaulting, because "this build has no mode
// machinery" and "the mode is chat" are different facts and the panel renders
// them differently.
func (svc *Service) handleModeGet(w http.ResponseWriter, _ *http.Request) {
	svc.mu.RLock()
	orch := svc.orchestrator
	svc.mu.RUnlock()

	if orch == nil {
		httputil.WriteJSON(w, http.StatusOK, map[string]any{"available": false})
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]any{
		"available": true,
		"mode":      string(orch.CurrentMode()),
	})
}

// handleModeSwitch transitions between chat and train modes.
// POST /api/v1/elite/mode/switch
// Body: {"mode": "train"} or {"mode": "chat"}
func (svc *Service) handleModeSwitch(w http.ResponseWriter, r *http.Request) {
	svc.mu.RLock()
	orch := svc.orchestrator
	svc.mu.RUnlock()

	if orch == nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("elite", "Mode orchestrator is not available"))
		return
	}

	var req struct {
		Mode string `json:"mode"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidBody(err))
		return
	}

	target := modelpool.Mode(req.Mode)
	if target != modelpool.ModeChat && target != modelpool.ModeTrain {
		httputil.WriteProblem(w, httputil.ProblemValidationInvalidParameter("mode", "mode must be 'chat' or 'train'"))
		return
	}

	if err := orch.SwitchMode(r.Context(), target); err != nil {
		httputil.WriteProblem(w, httputil.ProblemServerInternal(err))
		return
	}

	httputil.WriteJSON(w, http.StatusOK, map[string]string{
		"mode":   string(orch.CurrentMode()),
		"status": "switched",
	})
}

// STUB HANDLERS (future features)

// handleRewardScores returns reward model scores (stub).
// GET /api/v1/elite/reward/scores
func (svc *Service) handleRewardScores(w http.ResponseWriter, _ *http.Request) {
	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"available": false,
		"message":   "Reward model scoring not yet implemented. Requires hardware.",
		"scores":    []interface{}{},
	})
}

// handleRAGIngest triggers RAG document ingestion (stub).
// POST /api/v1/elite/rag/ingest
func (svc *Service) handleRAGIngest(w http.ResponseWriter, _ *http.Request) {
	httputil.WriteJSON(w, http.StatusOK, map[string]interface{}{
		"available": false,
		"message":   "RAG ingestion not yet implemented. Requires embedding model on hardware.",
	})
}
