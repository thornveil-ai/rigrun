// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package training

import (
	"errors"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

func TestAirgap_TrainingProcessIsToldToStayOffline(t *testing.T) {
	prev := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(prev) })

	base := []string{"PATH=/usr/bin"}

	offline.SetOfflineMode(false)
	onlineEnv := trainingCommandEnv(base)
	for _, entry := range onlineEnv {
		if strings.HasPrefix(entry, "HF_HUB_OFFLINE=") || strings.HasPrefix(entry, "TRANSFORMERS_OFFLINE=") {
			t.Fatalf("online training env unexpectedly set %q", entry)
		}
	}
	if got := trainingFailureMessage(errors.New("exit status 1")); !strings.Contains(got, "exit status 1") {
		t.Errorf("online failure message = %q, want exit status", got)
	}

	offline.SetOfflineMode(true)
	offlineEnv := trainingCommandEnv(base)
	hasHF := false
	hasTF := false
	for _, entry := range offlineEnv {
		if entry == "HF_HUB_OFFLINE=1" {
			hasHF = true
		}
		if entry == "TRANSFORMERS_OFFLINE=1" {
			hasTF = true
		}
	}
	if !hasHF || !hasTF {
		t.Fatalf("offline training env = %v, want HF_HUB_OFFLINE=1 and TRANSFORMERS_OFFLINE=1", offlineEnv)
	}

	wantMsg := "The base model is not on this PC, and Air-gapped is on, so RigRun did not download it."
	if got := trainingFailureMessage(errors.New("exit status 1")); got != wantMsg {
		t.Errorf("offline failure message = %q, want %q", got, wantMsg)
	}
}
