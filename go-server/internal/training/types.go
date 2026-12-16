// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package training provides the dataset builder and fine-tuning pipeline
// for the Elite continuous improvement system. It converts feedback,
// conversations, and test harness results into training data for LoRA
// fine-tuning of local models.
package training

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// DATASET ENTRY

// DatasetEntry is a single training example in instruction-tuning format.
type DatasetEntry struct {
	// System is the optional system prompt context.
	System string `json:"system,omitempty"`
	// Instruction is the user's input/prompt.
	Instruction string `json:"instruction"`
	// Output is the target response (either approved original or user correction).
	Output string `json:"output"`
	// Rejected is the optional dispreferred response (original model output when corrected),
	// used when exporting preference pairs for SimPO/DPO training.
	Rejected string `json:"rejected,omitempty"`
	// Category classifies the entry: "conversation", "test_harness", "correction".
	Category string `json:"category"`
	// Source identifies where this entry came from.
	Source string `json:"source"`
	// Quality is a score from 0.0 to 1.0 (1.0 = thumbs up, 0.8 = correction, etc.)
	Quality float64 `json:"quality"`
	// Model is which model generated the original response.
	Model string `json:"model,omitempty"`
}

// TurnSkipReason identifies why a rated feedback row was skipped during dataset build.
type TurnSkipReason string

const (
	// SkipReasonNone indicates the rated turn resolved cleanly.
	SkipReasonNone TurnSkipReason = ""
	// SkipReasonTemporaryID indicates the message ID uses a client-side streaming-* or optimistic-* prefix.
	SkipReasonTemporaryID TurnSkipReason = "temporary_id"
	// SkipReasonMissing indicates the conversation or message does not exist for the caller.
	SkipReasonMissing TurnSkipReason = "missing"
	// SkipReasonSoftDeleted indicates the conversation has been soft-deleted.
	SkipReasonSoftDeleted TurnSkipReason = "soft_deleted"
	// SkipReasonNotAssistant indicates the rated message is not an assistant response.
	SkipReasonNotAssistant TurnSkipReason = "not_assistant"
	// SkipReasonNoParent indicates the rated assistant message has no parent prompt message.
	SkipReasonNoParent TurnSkipReason = "no_parent"
	// SkipReasonClassified indicates the conversation or message is marked above unclassified.
	SkipReasonClassified TurnSkipReason = "classified"
)

// ResolvedFeedbackTurn holds the prompt/response pair resolved at build time from the chat store.
type ResolvedFeedbackTurn struct {
	System      string
	Instruction string
	Output      string
	Model       string
}

// FeedbackTurnResolver resolves a rated (conversationID, messageID) pair on behalf of the caller in ctx.
type FeedbackTurnResolver interface {
	ResolveFeedbackTurn(ctx context.Context, conversationID, messageID string) (*ResolvedFeedbackTurn, TurnSkipReason, error)
}

// DATASET BUILD JOB

// BuildStatus tracks the state of a dataset build.
type BuildStatus struct {
	// ID is the unique build identifier.
	ID string `json:"id"`
	// Status is "pending", "building", "complete", "failed".
	Status string `json:"status"`
	// TotalEntries is the number of entries in the final dataset.
	TotalEntries int `json:"total_entries"`
	// ByCategory breaks down entries by category.
	ByCategory map[string]int `json:"by_category"`
	// StartedAt is when the build started.
	StartedAt time.Time `json:"started_at"`
	// CompletedAt is when the build finished (zero if not done).
	CompletedAt time.Time `json:"completed_at"`
	// Error is set if the build failed.
	Error string `json:"error,omitempty"`

	// Per-reason counts of rated feedback rows skipped during build.
	SkippedTemporaryID  int `json:"skipped_temporary_id"`
	SkippedMissing      int `json:"skipped_missing"`
	SkippedSoftDeleted  int `json:"skipped_soft_deleted"`
	SkippedNotAssistant int `json:"skipped_not_assistant"`
	SkippedNoParent     int `json:"skipped_no_parent"`
	SkippedClassified   int `json:"skipped_classified"`
}

// JOB STATUS
//
// The lifecycle a TrainingJob moves through. These were bare string literals
// spread across trainer.go and the handlers, which is how "cancelled" came to
// be spelled "failed": CancelJob had no status of its own to set, so it
// borrowed the one next to it and the history claimed the run had crashed.
const (
	// StatusPreparing is dataset build and script generation.
	StatusPreparing = "preparing"
	// StatusTraining is the Python subprocess running.
	StatusTraining = "training"
	// StatusConverting is GGUF conversion.
	StatusConverting = "converting"
	// StatusRegistering is Ollama registration.
	StatusRegistering = "registering"
	// StatusCancelling means a cancel has been requested and the job's context
	// has been cancelled, but the pipeline has not yet unwound. It is a RUNNING
	// state: the start guard still refuses a second job while it holds.
	StatusCancelling = "cancelling"
	// StatusCancelled is the terminal state of a job the user stopped. Distinct
	// from StatusFailed on purpose -- a run the operator ended is not a defect,
	// and reporting it as one buries the real failures in the history list.
	StatusCancelled = "cancelled"
	// StatusReady is a completed run whose model was registered.
	StatusReady = "ready"
	// StatusFailed is a run that ended on an error.
	StatusFailed = "failed"
)

// jobIsRunning reports whether a job in this state still owns the GPU.
//
// StatusCancelling is in this set deliberately. CancelJob used to null the
// active job outright, which released the start guard while the Python process
// was still on the card, so a second run could be launched on top of the first.
func jobIsRunning(status string) bool {
	switch status {
	case StatusPreparing, StatusTraining, StatusConverting, StatusRegistering, StatusCancelling:
		return true
	}
	return false
}

// LOSS TYPE

// LossType selects the training algorithm.
type LossType string

const (
	// LossSFT is standard supervised fine-tuning with instruction data.
	LossSFT LossType = "sft"
	// LossSimPO is Simple Preference Optimization (CPOTrainer with loss_type="simpo").
	LossSimPO LossType = "simpo"
	// LossGRPO is Group Relative Policy Optimization.
	LossGRPO LossType = "grpo"
	// LossSAPO is Self-play Alignment from Preference Optimization (GRPOTrainer with loss_type="sapo").
	LossSAPO LossType = "sapo"
	// LossDPO is Direct Preference Optimization.
	LossDPO LossType = "dpo"
	// LossAERO is Adaptive EMA-Relative Optimization (ArXiv 2602.14338). 48% compute reduction vs GRPO.
	LossAERO LossType = "aero"
	// LossIterDPO is Iterative DPO with Verifiable Rewards (ArXiv 2503.12854). Multi-round DPO.
	//
	// DECLARED, NOT IMPLEMENTED -- see implementedLossTypes. LossDPO, LossAERO
	// and LossIterDPO have no script generator. They are kept because the
	// TrainingConfig fields that parameterise them (IterDPORounds,
	// AEROEMADecay) are part of the wire format and deleting the constants
	// would leave those fields naming nothing.
	LossIterDPO LossType = "iter_dpo"
)

// implementedLossTypes are the modes GenerateTrainScript can actually emit a
// script for -- and therefore the only ones a job may be started with.
//
// P3-128: GenerateTrainScript's switch ended in `default: generateSFTScript`,
// so a job configured for dpo, aero or iter_dpo silently ran supervised
// fine-tuning instead. The same shape as the SAPO substitution and with less
// excuse, because these three are not advertised anywhere: nothing in the
// product would ever have told the operator the algorithm had been swapped.
var implementedLossTypes = map[LossType]bool{
	LossSFT:   true,
	LossSimPO: true,
	LossGRPO:  true,
	LossSAPO:  true,
}

// ValidateLossType reports whether a job may be started with this mode.
//
// The empty string is accepted and means LossSFT, which is what
// DefaultTrainingConfig produces and what an omitted `loss_type` in a request
// body decodes to. Everything else must have a script generator behind it: a
// mode the pipeline cannot run is refused at StartJob rather than substituted,
// so the answer to "which algorithm ran?" is always the one that was asked for.
func ValidateLossType(lt LossType) error {
	if lt == "" || implementedLossTypes[lt] {
		return nil
	}
	return fmt.Errorf("training mode %q is not implemented: no training script exists for it "+
		"(available: sft, simpo, grpo, sapo)", string(lt))
}

var (
	// safeBaseModelPattern permits HuggingFace org/repo or Ollama model:tag identifiers
	// without quotes, whitespace, shell/Python metacharacters, or leading dashes/slashes.
	safeBaseModelPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$`)

	// safeOutputModelPattern permits Ollama model:tag identifiers that are also safe
	// single-segment filename prefixes (no path separators '/' or '\\').
	safeOutputModelPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

	// allowedQuantizeMethods enumerates valid Unsloth GGUF quantization methods.
	allowedQuantizeMethods = map[string]bool{
		"q2_k":          true,
		"q3_k_s":        true,
		"q3_k_m":        true,
		"q3_k_l":        true,
		"q4_0":          true,
		"q4_1":          true,
		"q4_k_s":        true,
		"q4_k_m":        true,
		"q5_0":          true,
		"q5_1":          true,
		"q5_k_s":        true,
		"q5_k_m":        true,
		"q6_k":          true,
		"q8_0":          true,
		"f16":           true,
		"bf16":          true,
		"f32":           true,
		"not_quantized": true,
	}
)

// ValidateTrainingConfigField validates loss_type, base_model, output_model, and quantize,
// returning the offending JSON field name when validation fails so HTTP handlers can
// report a 400 client error naming the exact field.
func ValidateTrainingConfigField(cfg TrainingConfig) (string, error) {
	if err := ValidateLossType(cfg.LossType); err != nil {
		return "loss_type", err
	}
	if !safeBaseModelPattern.MatchString(cfg.BaseModel) ||
		strings.Contains(cfg.BaseModel, "..") ||
		strings.Count(cfg.BaseModel, "/") > 1 {
		return "base_model", fmt.Errorf(
			"invalid base_model %q: must match [A-Za-z0-9._:/-] (at most one '/', no '..')",
			cfg.BaseModel,
		)
	}
	if !safeOutputModelPattern.MatchString(cfg.OutputModel) ||
		strings.Contains(cfg.OutputModel, "..") {
		return "output_model", fmt.Errorf(
			"invalid output_model %q: must match [A-Za-z0-9._:-] with no path separators or '..'",
			cfg.OutputModel,
		)
	}
	if !allowedQuantizeMethods[cfg.Quantize] {
		return "quantize", fmt.Errorf(
			"unsupported quantize method %q (allowed: q2_k, q3_k_s, q3_k_m, q3_k_l, q4_0, q4_1, q4_k_s, q4_k_m, q5_0, q5_1, q5_k_s, q5_k_m, q6_k, q8_0, f16, bf16, f32, not_quantized)",
			cfg.Quantize,
		)
	}
	return "", nil
}

// ValidateTrainingConfig validates all security-sensitive TrainingConfig fields.
func ValidateTrainingConfig(cfg TrainingConfig) error {
	_, err := ValidateTrainingConfigField(cfg)
	return err
}

// SafeModelFilenameStem converts an Ollama model:tag identifier (such as the default
// "rigrun-elite:v1") into a cross-platform filesystem-safe filename stem ("rigrun-elite-v1")
// so GGUF output paths never contain ':' (which Windows NTFS rejects or treats as an ADS stream).
func SafeModelFilenameStem(outputModel string) string {
	return strings.NewReplacer(":", "-", "/", "-", "\\", "-").Replace(outputModel)
}

// PREFERENCE PAIR

// PreferencePair is a single preference example for SimPO/DPO training.
type PreferencePair struct {
	// Prompt is the user input.
	Prompt string `json:"prompt"`
	// Chosen is the preferred response.
	Chosen string `json:"chosen"`
	// Rejected is the dispreferred response.
	Rejected string `json:"rejected"`
}

// TRAINING JOB

// TrainingConfig defines parameters for a fine-tuning run.
type TrainingConfig struct {
	// BaseModel is the model to fine-tune (e.g., "gemma4:31b").
	BaseModel string `json:"base_model"`
	// OutputModel is the name for the fine-tuned model (e.g., "rigrun-elite:v1").
	OutputModel string `json:"output_model"`
	// LossType selects the training algorithm: sft, simpo, grpo, sapo, dpo, aero, iter_dpo.
	LossType LossType `json:"loss_type"`
	// LoRAR is the LoRA rank (default 64).
	LoRAR int `json:"lora_r"`
	// LoRAAlpha is the LoRA alpha (default 128).
	LoRAAlpha int `json:"lora_alpha"`
	// UseDoRA enables Weight-Decomposed Low-Rank Adaptation (default true).
	UseDoRA bool `json:"use_dora"`
	// LoadIn4Bit loads the base model in 4-bit quantization (default false for 96GB).
	LoadIn4Bit bool `json:"load_in_4bit"`
	// UseFP8 uses FP8 LoRA quantization for GRPO memory savings (default false).
	UseFP8 bool `json:"use_fp8"`
	// Epochs is the number of training epochs (default 3).
	Epochs int `json:"epochs"`
	// BatchSize is the training batch size (default 4).
	BatchSize int `json:"batch_size"`
	// LearningRate is the learning rate (default 2e-4).
	LearningRate float64 `json:"learning_rate"`
	// MaxSeqLength is the maximum sequence length (default 8192).
	MaxSeqLength int `json:"max_seq_length"`
	// Quantize is the output quantization (e.g., "q6_k", "q4_k_m").
	Quantize string `json:"quantize"`
	// NumGenerations is the number of completions per prompt for GRPO/AERO (default 2, per 2-GRPO).
	NumGenerations int `json:"num_generations,omitempty"`
	// SaveSteps is the checkpoint interval in steps (default 50).
	SaveSteps int `json:"save_steps,omitempty"`
	// IterDPORounds is the number of rounds for iterative DPO (default 3).
	IterDPORounds int `json:"iter_dpo_rounds,omitempty"`
	// AEROEMADecay is the EMA decay factor for AERO baseline (default 0.99).
	AEROEMADecay float64 `json:"aero_ema_decay,omitempty"`
}

// DefaultTrainingConfig returns sensible defaults for 27B LoRA bf16 fine-tuning on 96GB VRAM.
func DefaultTrainingConfig() TrainingConfig {
	return TrainingConfig{
		BaseModel:      "gemma4:31b",
		OutputModel:    "rigrun-elite:v1",
		LossType:       LossSFT,
		LoRAR:          64,
		LoRAAlpha:      128,
		UseDoRA:        true,
		LoadIn4Bit:     false,
		UseFP8:         false,
		Epochs:         3,
		BatchSize:      4,
		LearningRate:   2e-4,
		MaxSeqLength:   8192,
		Quantize:       "q6_k",
		NumGenerations: 2, // 2-GRPO: 98% of 16-GRPO perf at 12.5% compute (ArXiv 2510.00977)
		SaveSteps:      50,
	}
}

// TrainingJob tracks a fine-tuning run's lifecycle.
type TrainingJob struct {
	// ID is the unique job identifier.
	ID string `json:"id"`
	// Status is one of the Status* constants above:
	// preparing|training|converting|registering|cancelling|cancelled|ready|failed.
	Status string `json:"status"`
	// Config is the training configuration.
	Config TrainingConfig `json:"config"`
	// Progress is the completion fraction (0.0-1.0).
	Progress float64 `json:"progress"`
	// Loss is the current/final training loss.
	Loss float64 `json:"loss"`
	// DatasetSize is the number of training examples used.
	DatasetSize int `json:"dataset_size"`
	// StartedAt is when training started.
	StartedAt time.Time `json:"started_at"`
	// CompletedAt is when training finished.
	CompletedAt time.Time `json:"completed_at"`
	// Error is set if training failed.
	Error string `json:"error,omitempty"`
}
