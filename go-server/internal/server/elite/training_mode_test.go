// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package elite

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/training"
)

// P3-128 (grouped): the mode that was selected must be the mode that runs.
//
// GET /elite/training/modes advertised four modes with names, descriptions and
// dataset shapes. Three of them had a route. SAPO did not, so the desktop panel
// posted it to /training/grpo as {"loss_type":"sapo"} and
// startTrainingWithMode overwrote the field immediately after decoding it. The
// operator got a 202, the panel showed no loss type at all, and GRPO ran.
//
// These drive the real mux with a real Trainer.

// newRawTrainerMuxWithTrainer builds an unwrapped ServeMux and returns its Trainer
// so tests can wait for async background pipelines before TempDir cleanup.
func newRawTrainerMuxWithTrainer(t *testing.T) (*http.ServeMux, *training.Trainer) {
	t.Helper()
	tmpDir := t.TempDir()
	trainer, err := training.NewTrainer(nil, training.NewDatasetBuilder(nil), tmpDir)
	if err != nil {
		t.Fatalf("NewTrainer: %v", err)
	}
	// Registered after t.TempDir() so LIFO cleanup drains any background training goroutine before RemoveAll.
	t.Cleanup(func() {
		for i := 0; i < 400 && trainer.ActiveJob() != nil; i++ {
			time.Sleep(5 * time.Millisecond)
		}
	})
	svc := NewService(nil, nil, nil, trainer, nil)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	return mux, trainer
}

// newRawTrainerMux builds an unwrapped ServeMux with a real Trainer so auth
// gate tests can exercise unauthenticated, non-admin, and local-owner requests directly.
func newRawTrainerMux(t *testing.T) *http.ServeMux {
	t.Helper()
	mux, _ := newRawTrainerMuxWithTrainer(t)
	return mux
}

// newTrainerMux builds a Service backed by a real Trainer writing into a temp
// dir, wrapped with authenticated local-owner admin claims so handler contract
// tests pass through RequireScopeOrAdmin("admin").
func newTrainerMux(t *testing.T) http.Handler {
	t.Helper()
	mux := newRawTrainerMux(t)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims := &auth.RigRunClaims{
			Role:  "admin",
			Perms: []string{"read", "write", "admin"},
		}
		claims.Subject = "local-owner"
		ctx := httputil.WithClaims(r.Context(), claims)
		mux.ServeHTTP(w, r.WithContext(ctx))
	})
}

// startedLossType posts to path and returns the status code and the loss_type
// the accepted job was actually configured with.
func startedLossType(t *testing.T, mux http.Handler, path, body string) (int, string, string) {
	t.Helper()
	var req *http.Request
	if body == "" {
		req = httptest.NewRequest("POST", path, nil)
	} else {
		req = httptest.NewRequest("POST", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusAccepted {
		return rec.Code, "", rec.Body.String()
	}
	var job struct {
		Config struct {
			LossType string `json:"loss_type"`
		} `json:"config"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &job); err != nil {
		t.Fatalf("decoding the 202 body from %s: %v (%s)", path, err, rec.Body.String())
	}
	return rec.Code, job.Config.LossType, rec.Body.String()
}

// Every mode the product advertises must have a route that runs it.
func TestEveryAdvertisedTrainingModeHasARouteThatRunsIt(t *testing.T) {
	mux := newTrainerMux(t)

	// The advertised set, read from the endpoint that advertises it rather
	// than hardcoded — so adding a mode to the list without adding a route
	// fails here rather than in the field.
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/v1/elite/training/modes", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /elite/training/modes = %d", rec.Code)
	}
	var advertised struct {
		Modes []struct {
			ID string `json:"id"`
		} `json:"modes"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &advertised); err != nil {
		t.Fatalf("decoding modes: %v", err)
	}
	if len(advertised.Modes) == 0 {
		t.Fatal("no training modes advertised")
	}

	for _, m := range advertised.Modes {
		mode := m.ID
		t.Run(mode, func(t *testing.T) {
			// sft is served by /training/start; the rest by their own route.
			path := "/api/v1/elite/training/" + mode
			if mode == "sft" {
				path = "/api/v1/elite/training/start"
			}
			code, got, raw := startedLossType(t, newTrainerMux(t), path, "")
			if code != http.StatusAccepted {
				t.Fatalf("POST %s = %d, want 202 (%s)", path, code, raw)
			}
			if got != mode {
				t.Fatalf("POST %s started a %q job, want %q", path, got, mode)
			}
		})
	}
}

// The mode-specific routes own the mode. A body claiming otherwise is not a
// second way to choose an algorithm — but now that every mode has a route, the
// force-assign can no longer be what discards a genuine choice.
func TestModeRouteOwnsTheMode(t *testing.T) {
	code, got, raw := startedLossType(t, newTrainerMux(t), "/api/v1/elite/training/grpo", `{"loss_type":"sapo"}`)
	if code != http.StatusAccepted {
		t.Fatalf("POST /training/grpo = %d (%s)", code, raw)
	}
	if got != "grpo" {
		t.Fatalf("POST /training/grpo started a %q job, want grpo", got)
	}
}

// /training/start honours loss_type from the body — and refuses a mode the
// pipeline cannot run instead of quietly substituting supervised fine-tuning.
func TestGenericStartRefusesAnUnimplementedMode(t *testing.T) {
	mux := newTrainerMux(t)

	code, got, _ := startedLossType(t, mux, "/api/v1/elite/training/start", `{"loss_type":"simpo"}`)
	if code != http.StatusAccepted || got != "simpo" {
		t.Fatalf("POST /training/start {simpo} = %d / %q, want 202 / simpo", code, got)
	}

	for _, mode := range []string{"dpo", "aero", "iter_dpo", "nonsense"} {
		code, got, raw := startedLossType(t, newTrainerMux(t), "/api/v1/elite/training/start", `{"loss_type":"`+mode+`"}`)
		if code == http.StatusAccepted {
			t.Errorf("POST /training/start {%s} was accepted and started a %q job", mode, got)
			continue
		}
		if !strings.Contains(raw, mode) {
			t.Errorf("the refusal for %s does not name the mode: %s", mode, raw)
		}
	}
}

// Cancel reports what actually happened.
//
// The handler answered {"status":"cancelled"} unconditionally, which was the
// HTTP-layer half of the same lie CancelJob told: at the moment it answers, the
// job is CANCELLING -- the context has been cancelled and the pipeline has not
// unwound. And a second cancel, or a cancel with nothing running, answered 500
// with the detail masked.
func TestCancelReportsTheStateItActuallyReached(t *testing.T) {
	mux := newTrainerMux(t)

	// Nothing running: a client error that names itself, not a masked 500.
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/v1/elite/training/cancel", nil))
	if rec.Code == http.StatusInternalServerError {
		t.Fatalf("cancelling with no active job answered 500: %s", rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "no active job") {
		t.Errorf("the refusal does not say why: %s", rec.Body.String())
	}
}
