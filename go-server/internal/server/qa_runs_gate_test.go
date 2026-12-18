// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"errors"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

func TestQARunAsksHostGateFirst(t *testing.T) {
	srv := NewServerWithConfig(0, ServerConfig{})

	t.Run("policy pinned to refuse", func(t *testing.T) {
		t.Setenv(sandbox.HostExecutionEnv, "never")
		run, err := srv.startQARun(t.TempDir())
		if err == nil {
			t.Fatalf("startQARun succeeded under RIGRUN_SANDBOX_HOST_EXECUTION=never: %+v", run)
		}
		var refusal *sandbox.ExecutionRefusal
		if !errors.As(err, &refusal) {
			t.Fatalf("startQARun error = %T (%v), want *sandbox.ExecutionRefusal", err, err)
		}
		if len(srv.qaRuns.runs) != 0 {
			t.Fatalf("qaRuns holds %d run(s) after gate refusal, want 0", len(srv.qaRuns.runs))
		}
	})

	t.Run("air-gapped posture refuses via host gate", func(t *testing.T) {
		t.Setenv(sandbox.HostExecutionEnv, "unclassified")
		prev := offline.IsOfflineMode()
		offline.SetOfflineMode(true)
		t.Cleanup(func() { offline.SetOfflineMode(prev) })

		run, err := srv.startQARun(t.TempDir())
		if err == nil {
			t.Fatalf("startQARun succeeded while Air-gapped: %+v", run)
		}
		var refusal *sandbox.ExecutionRefusal
		if !errors.As(err, &refusal) {
			t.Fatalf("startQARun error = %T (%v), want *sandbox.ExecutionRefusal", err, err)
		}
		if !strings.Contains(err.Error(), "Air-gapped") {
			t.Errorf("startQARun error = %q, want mention of Air-gapped", err.Error())
		}
		if len(srv.qaRuns.runs) != 0 {
			t.Fatalf("qaRuns holds %d run(s) after Air-gapped refusal, want 0", len(srv.qaRuns.runs))
		}
	})

	t.Run("control policy allow reaches qaPreflight", func(t *testing.T) {
		t.Setenv(sandbox.HostExecutionEnv, "unclassified")
		_, err := srv.startQARun(t.TempDir())
		if err == nil {
			t.Fatal("startQARun succeeded on empty directory without package.json")
		}
		var refusal *sandbox.ExecutionRefusal
		if errors.As(err, &refusal) {
			t.Fatalf("control failed: host gate refused when policy allowed: %v", err)
		}
		if !strings.Contains(err.Error(), "package.json") {
			t.Errorf("control error = %q, want package.json preflight error", err.Error())
		}
	})
}
