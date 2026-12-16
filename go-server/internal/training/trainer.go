// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package training

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/offline"
)

// TRAINER

// datasetSource is the slice of *DatasetBuilder the pipeline actually uses.
//
// Narrowing the field to an interface is what makes cancellation testable at
// all: step 1 is the only step a test can hold open without a GPU, a Python
// interpreter or a feedback database, so a builder whose Build blocks is the
// seam a cancel can be raced against. *DatasetBuilder is the only production
// implementation and NewTrainer still takes it by concrete type.
type datasetSource interface {
	Build(ctx context.Context) (*BuildStatus, error)
	Entries() []DatasetEntry
}

// Trainer manages fine-tuning jobs as subprocess invocations.
// It generates a Python training script from a template, runs Unsloth,
// converts the output to GGUF, and registers with Ollama.
type Trainer struct {
	backend   backend.InferenceBackend
	builder   datasetSource
	workDir   string // base directory for training artifacts
	mu        sync.Mutex
	activeJob *TrainingJob

	// jobCancel cancels the context the active job's pipeline runs under --
	// including the exec.CommandContext that owns the Python process. It is the
	// entire mechanism by which Cancel cancels anything.
	//
	// P3-128: there was no such field. CancelJob wrote "failed" into the job
	// and returned, and the job ran to completion on the GPU behind a UI that
	// said it had stopped. The context the pipeline was handed came from
	// context.WithoutCancel, which by construction can never be cancelled, so
	// there was not even a channel the process could have been reached through.
	jobCancel context.CancelFunc

	// cancelRequested records that CancelJob was called for the ACTIVE job. It
	// is what makes the terminal state "cancelled" instead of the "ready" the
	// pipeline's own defer would otherwise write.
	cancelRequested bool

	jobHistory []*TrainingJob
}

// NewTrainer creates a new trainer.
//
// workDir defaults to envutil.DataDir + /training -- $RIGRUN_DATA_DIR/training
// when the variable is set, ~/.rigrun/training otherwise (P5-26).
func NewTrainer(b backend.InferenceBackend, builder *DatasetBuilder, workDir string) (*Trainer, error) {
	if workDir == "" {
		d, err := envutil.DataPath("training")
		if err != nil {
			return nil, fmt.Errorf("cannot resolve the training dir: %w", err)
		}
		workDir = d
	}
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		return nil, fmt.Errorf("create training dir: %w", err)
	}

	return &Trainer{
		backend: b,
		builder: builder,
		workDir: workDir,
	}, nil
}

// StartJob begins a new fine-tuning job. Only one job can run at a time.
//
// ctx supplies the job's VALUES (the classification marking the request
// carried, for one) and nothing else: the caller is expected to hand in a
// detached context, and the pipeline's lifetime is governed by the cancellable
// context derived here. That derivation is the point -- see Trainer.jobCancel.
func (t *Trainer) StartJob(ctx context.Context, config TrainingConfig) (*TrainingJob, error) {
	// Refused before the guard is taken: a mode with no script generator or an
	// invalid model/quantize identifier must never occupy the trainer or reach
	// Python script execution.
	if err := ValidateTrainingConfig(config); err != nil {
		return nil, err
	}

	t.mu.Lock()
	defer t.mu.Unlock()

	if t.activeJob != nil && jobIsRunning(t.activeJob.Status) {
		return nil, fmt.Errorf("a training job is already running: %s", t.activeJob.ID)
	}

	// Nanoseconds, not seconds: two jobs started in the same second used to
	// receive the SAME ID, so the history list -- which the desktop keys by
	// job.id -- collapsed them into one row.
	jobID := fmt.Sprintf("job-%d", time.Now().UnixNano())
	job := &TrainingJob{
		ID:        jobID,
		Status:    StatusPreparing,
		Config:    config,
		StartedAt: time.Now(),
	}

	jobCtx, cancel := context.WithCancel(ctx)
	t.activeJob = job
	t.jobCancel = cancel
	t.cancelRequested = false
	snapshot := *job

	// Run the training pipeline in a goroutine. Return a snapshot copy (matching
	// ActiveJob and JobHistory) because runPipeline immediately mutates `job`
	// while HTTP start handlers marshal the returned value into the 202 response.
	go t.runPipeline(jobCtx, job)

	return &snapshot, nil
}

// CancelJob cancels the active job: it cancels the context the pipeline and the
// Python subprocess run under, and marks the job StatusCancelling.
//
// It deliberately does NOT record the job as finished. runPipeline's own defer
// owns the transition to a terminal state, the single append to history and the
// release of the start guard -- so a cancelled run is written to history exactly
// once, and the guard is not released until the process is actually gone.
//
// P3-128: this function used to do all three of those things itself while the
// process ran on. The job was appended to history a second time by the defer;
// the pipeline kept mutating the object already IN the history, so a "cancelled"
// entry visibly flipped to converting and then to ready; and nulling activeJob
// let a second run be launched onto a GPU the first had not let go of.
func (t *Trainer) CancelJob() error {
	t.mu.Lock()
	if t.activeJob == nil {
		t.mu.Unlock()
		return fmt.Errorf("no active job to cancel")
	}
	if t.cancelRequested {
		id := t.activeJob.ID
		t.mu.Unlock()
		return fmt.Errorf("job %s is already cancelling", id)
	}
	t.cancelRequested = true
	t.activeJob.Status = StatusCancelling
	t.activeJob.Error = "cancelled by user"
	cancel := t.jobCancel
	id := t.activeJob.ID
	t.mu.Unlock()

	// Outside the lock: the pipeline goroutine takes t.mu as it unwinds, and
	// there is no reason to make the caller wait behind it.
	if cancel != nil {
		cancel()
	}
	log.Printf("TRAINER | %s | cancel requested -- job context cancelled", id)
	return nil
}

// ActiveJob returns a snapshot of the currently running job, or nil.
//
// A COPY, because the pipeline goroutine mutates the live job (progress,
// status, loss) throughout the run while the status handler is marshalling it.
// Handing out the pointer made every poll of /elite/training/status a data race
// against updateStatus.
func (t *Trainer) ActiveJob() *TrainingJob {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.activeJob == nil {
		return nil
	}
	snapshot := *t.activeJob
	return &snapshot
}

// JobHistory returns snapshots of completed/failed/cancelled jobs, oldest first.
func (t *Trainer) JobHistory() []*TrainingJob {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]*TrainingJob, len(t.jobHistory))
	for i, j := range t.jobHistory {
		snapshot := *j
		out[i] = &snapshot
	}
	return out
}

// runPipeline executes the full training pipeline:
// 1. Build dataset → export JSONL
// 2. Generate Python training script
// 3. Run Unsloth training
// 4. Convert to GGUF
// 5. Register with Ollama via Modelfile
// 6. Mark job as ready
func (t *Trainer) runPipeline(ctx context.Context, job *TrainingJob) {
	jobDir := filepath.Join(t.workDir, job.ID)
	datasetPath := filepath.Join(jobDir, "dataset.jsonl")

	defer func() {
		// Remove plain-text rated turns before publishing terminal job state so
		// deleted or classified-later chats never linger in <workDir>/<job>/dataset.jsonl
		// across ready, failed, or cancelled runs.
		_ = os.Remove(datasetPath)

		t.mu.Lock()
		switch {
		case t.cancelRequested:
			// The user's decision outranks whatever state the unwinding
			// pipeline happened to leave behind -- including the "training
			// failed: signal: killed" that cancelling the process produces,
			// which is the cancellation, not a defect.
			job.Status = StatusCancelled
			job.Error = "cancelled by user"
		case job.Status != StatusFailed:
			job.Status = StatusReady
			job.Progress = 1.0
		}
		job.CompletedAt = time.Now()
		t.jobHistory = append(t.jobHistory, job)
		t.activeJob = nil
		if t.jobCancel != nil {
			// Release the context's resources; the job is over either way.
			t.jobCancel()
			t.jobCancel = nil
		}
		t.cancelRequested = false
		t.mu.Unlock()
	}()

	if err := os.MkdirAll(jobDir, 0o700); err != nil {
		t.failJob(job, "create job dir: %v", err)
		return
	}

	// Step 1: Build and export dataset
	log.Printf("TRAINER | %s | step 1: building dataset (mode: %s)...", job.ID, job.Config.LossType)
	t.updateStatus(job, StatusPreparing, 0.1)

	_, err := t.builder.Build(ctx)
	if err != nil {
		t.failJob(job, "build dataset: %v", err)
		return
	}

	entries := t.builder.Entries()
	if len(entries) == 0 {
		t.failJob(job, "no training entries available")
		return
	}
	job.DatasetSize = len(entries)

	f, err := os.OpenFile(datasetPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		t.failJob(job, "create dataset file: %v", err)
		return
	}

	// Select export format based on loss type
	var exportFormat ExportFormat
	switch job.Config.LossType {
	case LossSimPO:
		exportFormat = FormatPreference
	case LossGRPO, LossSAPO:
		exportFormat = FormatPromptOnly
	default:
		exportFormat = FormatOpenAI
	}

	if err := Export(entries, exportFormat, f); err != nil {
		f.Close()
		t.failJob(job, "export dataset: %v", err)
		return
	}
	f.Close()
	log.Printf("TRAINER | %s | exported %d entries (%s format) to %s", job.ID, len(entries), exportFormat, datasetPath)

	if t.stopped(ctx, job) {
		return
	}

	// Step 2: Generate training script
	log.Printf("TRAINER | %s | step 2: generating training script...", job.ID)
	t.updateStatus(job, StatusPreparing, 0.2)

	scriptPath := filepath.Join(jobDir, "train.py")
	configPath := filepath.Join(jobDir, TrainScriptConfigFile)
	outputDir := filepath.Join(jobDir, "output")
	if err := os.MkdirAll(outputDir, 0o700); err != nil {
		t.failJob(job, "create output dir: %v", err)
		return
	}

	cfgBytes, err := MarshalTrainScriptConfig(job.Config, datasetPath, outputDir)
	if err != nil {
		t.failJob(job, "marshal training config: %v", err)
		return
	}
	if err := os.WriteFile(configPath, cfgBytes, 0o600); err != nil {
		t.failJob(job, "write training config: %v", err)
		return
	}

	script, err := GenerateTrainScript(job.Config, datasetPath, outputDir)
	if err != nil {
		t.failJob(job, "generate training script: %v", err)
		return
	}
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.failJob(job, "write training script: %v", err)
		return
	}

	if t.stopped(ctx, job) {
		return
	}

	// Step 3: Run training
	log.Printf("TRAINER | %s | step 3: running Unsloth training...", job.ID)
	t.updateStatus(job, StatusTraining, 0.3)

	cmd := exec.CommandContext(ctx, "python", scriptPath)
	cmd.Dir = jobDir
	cmd.Env = trainingCommandEnv(os.Environ())
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		t.failJob(job, "%s", trainingFailureMessage(err))
		return
	}
	if t.stopped(ctx, job) {
		return
	}
	t.updateStatus(job, StatusConverting, 0.7)

	// Step 4: GGUF conversion is handled by Unsloth in the script
	log.Printf("TRAINER | %s | step 4: GGUF output should be in %s", job.ID, outputDir)

	if t.stopped(ctx, job) {
		return
	}

	// Step 5: Register with Ollama
	log.Printf("TRAINER | %s | step 5: registering with Ollama...", job.ID)
	t.updateStatus(job, StatusRegistering, 0.85)

	outputStem := SafeModelFilenameStem(job.Config.OutputModel)
	ggufPath := filepath.Join(outputDir, outputStem+"-"+job.Config.Quantize+".gguf")
	// If the expected GGUF doesn't exist, try to find any .gguf file
	if _, err := os.Stat(ggufPath); os.IsNotExist(err) {
		matches, _ := filepath.Glob(filepath.Join(outputDir, "*.gguf"))
		if len(matches) > 0 {
			ggufPath = matches[0]
		} else {
			t.failJob(job, "no GGUF file found in %s", outputDir)
			return
		}
	}

	modelfile := GenerateModelfile(ggufPath, job.Config)
	modelfilePath := filepath.Join(jobDir, "Modelfile")
	if err := os.WriteFile(modelfilePath, []byte(modelfile), 0o644); err != nil {
		t.failJob(job, "write Modelfile: %v", err)
		return
	}

	if t.backend != nil {
		if registrar, ok := t.backend.(backend.ModelRegistrar); ok {
			if err := registrar.RegisterModel(ctx, job.Config.OutputModel, modelfile); err != nil {
				t.failJob(job, "register model: %v", err)
				return
			}
		} else {
			log.Printf("TRAINER | %s | WARNING: backend does not support model registration, skipping Ollama registration", job.ID)
		}
	}

	t.updateStatus(job, StatusReady, 1.0)
	log.Printf("TRAINER | %s | complete! Model registered as %s", job.ID, job.Config.OutputModel)
}

// stopped reports whether the pipeline should abandon the run, and is checked
// between steps.
//
// Cancelling the context kills the Python subprocess, but only while it is the
// step in progress. A cancel that lands during GGUF conversion or Ollama
// registration would otherwise be ignored for the rest of the pipeline, and the
// run the user stopped would still finish by registering a model.
func (t *Trainer) stopped(ctx context.Context, job *TrainingJob) bool {
	if ctx.Err() == nil {
		return false
	}
	log.Printf("TRAINER | %s | stopping: %v", job.ID, ctx.Err())
	return true
}

// updateStatus advances the job's step, unless a cancel is in flight.
//
// The guard is what stops a "cancelled" job from visibly flipping back to
// converting and then ready: the pipeline goroutine is still unwinding when
// CancelJob returns, and every step it has left to run would otherwise
// overwrite the state the user was just shown.
func (t *Trainer) updateStatus(job *TrainingJob, status string, progress float64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cancelRequested {
		return
	}
	job.Status = status
	job.Progress = progress
}

func (t *Trainer) failJob(job *TrainingJob, format string, args ...interface{}) {
	t.mu.Lock()
	defer t.mu.Unlock()
	job.Status = StatusFailed
	job.Error = fmt.Sprintf(format, args...)
	log.Printf("TRAINER | %s | FAILED: %s", job.ID, job.Error)
}

const airGappedTrainingFailureMsg = "The base model is not on this PC, and Air-gapped is on, so RigRun did not download it."

func trainingCommandEnv(base []string) []string {
	out := make([]string, len(base), len(base)+2)
	copy(out, base)
	if offline.IsOfflineMode() {
		out = append(out, "HF_HUB_OFFLINE=1", "TRANSFORMERS_OFFLINE=1")
	}
	return out
}

func trainingFailureMessage(err error) string {
	if offline.IsOfflineMode() {
		return airGappedTrainingFailureMsg
	}
	return fmt.Sprintf("training failed: %v", err)
}
