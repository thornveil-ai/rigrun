// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

func TestToolSupportLevel_String(t *testing.T) {
	t.Parallel()

	if ToolSupportNone.String() != "None" {
		t.Error("None")
	}
	if ToolSupportBasic.String() != "Basic" {
		t.Error("Basic")
	}
	if ToolSupportGood.String() != "Good" {
		t.Error("Good")
	}
	if ToolSupportExcellent.String() != "Excellent" {
		t.Error("Excellent")
	}
}

func TestSupportsTools(t *testing.T) {
	t.Parallel()

	if !SupportsTools("gemma4") {
		t.Error("gemma4 should support")
	}
	if !SupportsTools("llama3.1") {
		t.Error("llama3.1 should support")
	}
}

func TestGetToolSupportLevel(t *testing.T) {
	t.Parallel()

	level := GetToolSupportLevel("gemma4")
	if level == ToolSupportNone {
		t.Error("expected support")
	}
}

func TestToolToOllama(t *testing.T) {
	t.Parallel()

	r := NewRegistry()
	tool := r.Get("Read")
	if tool == nil {
		t.Fatal("Read not found")
	}
	ot := ToolToOllama(tool)
	if ot.Function.Name != "Read" {
		t.Error("expected Read")
	}
}

func TestRegistryToOllamaTools(t *testing.T) {
	t.Parallel()

	r := NewRegistry()
	tools := r.ToOllamaTools()
	if len(tools) == 0 {
		t.Error("expected tools")
	}
}

func TestParseModelSize(t *testing.T) {
	t.Parallel()

	if ParseModelSize("gemma4:e4b") != 7.0 {
		t.Error("expected 7")
	}
	if ParseModelSize("llama3.1:70b") != 70.0 {
		t.Error("expected 70")
	}
}

func TestGetModelFamily(t *testing.T) {
	t.Parallel()

	if GetModelFamily("gemma4:e4b") != "gemma4" {
		t.Error("expected gemma4")
	}
}

func TestGetSizeTier(t *testing.T) {
	t.Parallel()

	if GetSizeTier(1.0) != SizeTiny {
		t.Error("1B=Tiny")
	}
	if GetSizeTier(7.0) != SizeMedium {
		t.Error("7B=Medium")
	}
	if GetSizeTier(70.0) != SizeXLarge {
		t.Error("70B=XLarge")
	}
}

func TestGenerateToolSystemPrompt(t *testing.T) {
	t.Parallel()

	r := NewRegistry()
	if GenerateToolSystemPrompt(r) == "" {
		t.Error("expected prompt")
	}
}

func TestToolCallingTips(t *testing.T) {
	t.Parallel()

	if len(ToolCallingTips()) == 0 {
		t.Error("expected tips")
	}
}

func TestCheckAgenticCapability(t *testing.T) {
	t.Parallel()

	rec := CheckAgenticCapability("gemma4:e4b")
	if rec.Recommendation == "" && !rec.Suitable {
		t.Error("expected suitable or recommendation")
	}
}

func TestGenerateToolSystemPromptAirGapForbidsImaginaryExecutionOffer(t *testing.T) {
	// Do not call t.Parallel(): offline.SetOfflineMode is process-wide.
	prev := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(prev) })
	offline.SetOfflineMode(true)

	r := NewRegistry()
	prompt := GenerateToolSystemPrompt(r)
	lower := strings.ToLower(prompt)
	if !strings.Contains(lower, "offline by choice") {
		t.Fatalf("expected 'offline by choice' in air-gapped tool prompt, got: %s", prompt)
	}
	if !strings.Contains(lower, "pretend") || !strings.Contains(lower, "imagination") {
		t.Errorf("air-gapped tool prompt must explicitly forbid offering to pretend to be online or run code in imagination; got:\n%s", prompt)
	}
	if strings.Contains(lower, "try an alternative approach") {
		t.Errorf("air-gapped tool prompt still tells the model to 'try an alternative approach', which causes imaginary execution offers:\n%s", prompt)
	}
}
