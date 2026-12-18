// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server_test

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/feedback"
	"github.com/thornveil-ai/rigrun/internal/server"
	"github.com/thornveil-ai/rigrun/internal/server/elite"
	"github.com/thornveil-ai/rigrun/internal/training"
)

func newTrainerDatasetTestRig(t *testing.T) (*datasetTestRig, *training.Trainer, string) {
	t.Helper()
	dir := t.TempDir()
	chatStore, err := chat.NewChatStoreWithDir(filepath.Join(dir, "chat"))
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	chatSvc := chat.NewService(chatStore)

	fbStore, err := feedback.NewStore(filepath.Join(dir, "feedback.db"))
	if err != nil {
		t.Fatalf("feedback.NewStore: %v", err)
	}
	t.Cleanup(func() { _ = fbStore.Close() })

	builder := training.NewDatasetBuilder(fbStore).WithTurnResolver(server.NewChatTurnResolver(chatSvc))
	workDir := filepath.Join(dir, "training_work")
	trainer, err := training.NewTrainer(nil, builder, workDir)
	if err != nil {
		t.Fatalf("training.NewTrainer: %v", err)
	}

	mux := http.NewServeMux()
	elite.NewService(nil, fbStore, builder, trainer, nil).RegisterRoutes(mux)

	conv, err := chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "K9 plaintext dataset cleanup check",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	uMsg, err := chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "UNIQUE_USER_QUESTION_K9_SECRET"},
	})
	if err != nil {
		t.Fatalf("AddMessage(user): %v", err)
	}
	aMsg, err := chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		ParentID: &uMsg.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "UNIQUE_ASSISTANT_ANSWER_K9_SECRET"},
	})
	if err != nil {
		t.Fatalf("AddMessage(assistant): %v", err)
	}

	rig := &datasetTestRig{chatSvc: chatSvc, fbStore: fbStore, builder: builder, mux: mux}
	if rec := rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages/"+aMsg.ID+"/feedback", `{"rating":"positive"}`); rec.Code != http.StatusOK {
		t.Fatalf("POST feedback = %d", rec.Code)
	}
	return rig, trainer, workDir
}

func waitForHistoryJob(t *testing.T, rig *datasetTestRig, trainer *training.Trainer) training.TrainingJob {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if trainer.ActiveJob() == nil && len(trainer.JobHistory()) > 0 {
			rec := rig.ownerDo(t, http.MethodGet, "/api/v1/elite/training/history", "")
			if rec.Code != http.StatusOK {
				t.Fatalf("GET training/history = %d", rec.Code)
			}
			var body struct {
				Jobs []training.TrainingJob `json:"jobs"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode training/history: %v", err)
			}
			if len(body.Jobs) > 0 {
				return body.Jobs[0]
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for training job to reach history")
	return training.TrainingJob{}
}

func assertNoPlainDatasetOrChatTextOnDisk(t *testing.T, workDir, jobID string) {
	t.Helper()
	dsPath := filepath.Join(workDir, jobID, "dataset.jsonl")
	if _, err := os.Stat(dsPath); !os.IsNotExist(err) {
		t.Fatalf("dataset.jsonl still exists after job %s ended (err=%v): %s", jobID, err, dsPath)
	}
	_ = filepath.Walk(filepath.Join(workDir, jobID), func(path string, info os.FileInfo, err error) error {
		if err != nil || info == nil || info.IsDir() {
			return nil
		}
		raw, rErr := os.ReadFile(path)
		if rErr != nil {
			return nil
		}
		s := string(raw)
		if strings.Contains(s, "UNIQUE_USER_QUESTION_K9_SECRET") || strings.Contains(s, "UNIQUE_ASSISTANT_ANSWER_K9_SECRET") {
			t.Errorf("chat text lingered on disk in %s after job %s ended", path, jobID)
		}
		return nil
	})
}

func TestTrainerRemovesDatasetJSONLOnFailedCancelledAndReadyPaths(t *testing.T) {
	t.Run("failed_no_python", func(t *testing.T) {
		t.Setenv("PATH", t.TempDir())
		rig, trainer, workDir := newTrainerDatasetTestRig(t)

		startRec := rig.ownerDo(t, http.MethodPost, "/api/v1/elite/training/start", `{}`)
		if startRec.Code != http.StatusAccepted {
			t.Fatalf("POST training/start = %d (%s)", startRec.Code, startRec.Body.String())
		}
		job := waitForHistoryJob(t, rig, trainer)
		if job.Status != training.StatusFailed {
			t.Fatalf("job.Status = %q, want %q", job.Status, training.StatusFailed)
		}
		if job.DatasetSize != 1 {
			t.Fatalf("job.DatasetSize = %d, want 1", job.DatasetSize)
		}
		assertNoPlainDatasetOrChatTextOnDisk(t, workDir, job.ID)
	})

	if runtime.GOOS == "windows" {
		return
	}

	t.Run("cancelled_in_flight", func(t *testing.T) {
		binDir := t.TempDir()
		markerFile := filepath.Join(binDir, "python_started.marker")
		fakePy := filepath.Join(binDir, "python")
		script := "#!/bin/sh\ntest -s dataset.jsonl || exit 42\ntouch \"" + markerFile + "\"\nexec sleep 30\n"
		if err := os.WriteFile(fakePy, []byte(script), 0o755); err != nil {
			t.Fatalf("write fake python: %v", err)
		}
		t.Setenv("PATH", binDir+":/usr/bin:/bin")

		rig, trainer, workDir := newTrainerDatasetTestRig(t)
		startRec := rig.ownerDo(t, http.MethodPost, "/api/v1/elite/training/start", `{}`)
		if startRec.Code != http.StatusAccepted {
			t.Fatalf("POST training/start = %d", startRec.Code)
		}

		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(markerFile); err == nil {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if _, err := os.Stat(markerFile); err != nil {
			t.Fatalf("fake python never observed dataset.jsonl before cancel: %v", err)
		}

		cancelRec := rig.ownerDo(t, http.MethodPost, "/api/v1/elite/training/cancel", `{}`)
		if cancelRec.Code != http.StatusOK {
			t.Fatalf("POST training/cancel = %d (%s)", cancelRec.Code, cancelRec.Body.String())
		}
		job := waitForHistoryJob(t, rig, trainer)
		if job.Status != training.StatusCancelled {
			t.Fatalf("job.Status = %q, want %q", job.Status, training.StatusCancelled)
		}
		assertNoPlainDatasetOrChatTextOnDisk(t, workDir, job.ID)
	})

	t.Run("ready_completed", func(t *testing.T) {
		binDir := t.TempDir()
		fakePy := filepath.Join(binDir, "python")
		script := "#!/bin/sh\ntest -s dataset.jsonl || exit 43\nmkdir -p output\necho gguf > output/rigrun-elite_v1-q6_k.gguf\nexit 0\n"
		if err := os.WriteFile(fakePy, []byte(script), 0o755); err != nil {
			t.Fatalf("write fake python: %v", err)
		}
		t.Setenv("PATH", binDir+":/usr/bin:/bin")

		rig, trainer, workDir := newTrainerDatasetTestRig(t)
		startRec := rig.ownerDo(t, http.MethodPost, "/api/v1/elite/training/start", `{}`)
		if startRec.Code != http.StatusAccepted {
			t.Fatalf("POST training/start = %d", startRec.Code)
		}
		job := waitForHistoryJob(t, rig, trainer)
		if job.Status != training.StatusReady {
			t.Fatalf("job.Status = %q, want %q (err=%s)", job.Status, training.StatusReady, job.Error)
		}
		assertNoPlainDatasetOrChatTextOnDisk(t, workDir, job.ID)
	})
}
