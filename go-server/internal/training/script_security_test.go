// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package training

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTrainingScriptSecurity_RejectsCodeInjectionAndReadsJSONConfig(t *testing.T) {
	t.Parallel()

	payloads := []struct {
		name   string
		mutate func(*TrainingConfig)
		field  string
	}{
		{
			name:   "output_model quote+newline python statement",
			mutate: func(c *TrainingConfig) { c.OutputModel = "m\"\nimport os; os.system('id')#" },
			field:  "output_model",
		},
		{
			name:   "base_model quote+newline python statement",
			mutate: func(c *TrainingConfig) { c.BaseModel = "gemma4:31b\"\n__import__('os').popen('whoami')#" },
			field:  "base_model",
		},
		{
			name:   "quantize quote+newline python statement",
			mutate: func(c *TrainingConfig) { c.Quantize = "q6_k\"\nraise SystemExit(99)#" },
			field:  "quantize",
		},
		{
			name:   "output_model path traversal",
			mutate: func(c *TrainingConfig) { c.OutputModel = "../escaped-model" },
			field:  "output_model",
		},
		{
			name:   "base_model path traversal",
			mutate: func(c *TrainingConfig) { c.BaseModel = "org/../../etc/passwd" },
			field:  "base_model",
		},
	}

	modes := []LossType{LossSFT, LossSimPO, LossGRPO, LossSAPO}

	for _, p := range payloads {
		t.Run(p.name, func(t *testing.T) {
			for _, mode := range modes {
				cfg := DefaultTrainingConfig()
				cfg.LossType = mode
				p.mutate(&cfg)

				gotField, err := ValidateTrainingConfigField(cfg)
				if err == nil {
					t.Fatalf("ValidateTrainingConfigField(%s) accepted payload %+v", mode, cfg)
				}
				if gotField != p.field {
					t.Fatalf("ValidateTrainingConfigField field = %q, want %q (err=%v)", gotField, p.field, err)
				}

				if _, err := GenerateTrainScript(cfg, "dataset.jsonl", "out"); err == nil {
					t.Fatalf("GenerateTrainScript(%s) accepted payload", mode)
				}

				tr, _ := newTestTrainer(t)
				if _, err := tr.StartJob(context.Background(), cfg); err == nil {
					t.Fatalf("StartJob(%s) accepted payload", mode)
				}
			}
		})
	}

	// Verify all three script generators load values from train_config.json rather than
	// interpolating BaseModel / OutputModel / datasetPath / outputDir into Python source.
	for _, mode := range modes {
		cfg := DefaultTrainingConfig()
		cfg.LossType = mode
		cfg.BaseModel = "unsloth/gemma-4-31b-it"
		cfg.OutputModel = "sentinel-unique-model:v9"
		cfg.Quantize = "q4_k_m"

		script, err := GenerateTrainScript(cfg, "/sentinel/dataset.jsonl", "/sentinel/outdir")
		if err != nil {
			t.Fatalf("GenerateTrainScript(%s): %v", mode, err)
		}
		for _, forbiddenLiteral := range []string{
			"unsloth/gemma-4-31b-it",
			"sentinel-unique-model:v9",
			"/sentinel/dataset.jsonl",
			"/sentinel/outdir",
		} {
			if strings.Contains(script, forbiddenLiteral) {
				t.Fatalf("GenerateTrainScript(%s) interpolated %q directly into Python source", mode, forbiddenLiteral)
			}
		}
		if !strings.Contains(script, `"train_config.json"`) || !strings.Contains(script, `json.load(`) {
			t.Fatalf("GenerateTrainScript(%s) does not load train_config.json via json.load", mode)
		}

		rawJSON, err := MarshalTrainScriptConfig(cfg, "/sentinel/dataset.jsonl", "/sentinel/outdir")
		if err != nil {
			t.Fatalf("MarshalTrainScriptConfig(%s): %v", mode, err)
		}
		var parsed TrainScriptConfig
		if err := json.Unmarshal(rawJSON, &parsed); err != nil {
			t.Fatalf("unmarshal TrainScriptConfig: %v", err)
		}
		if parsed.BaseModel != cfg.BaseModel || parsed.OutputModel != cfg.OutputModel || parsed.Quantize != cfg.Quantize {
			t.Fatalf("unexpected TrainScriptConfig roundtrip: %+v", parsed)
		}
		if strings.Contains(parsed.OutputStem, ":") {
			t.Fatalf("OutputStem %q still contains ':'", parsed.OutputStem)
		}
	}
}

func TestSimPOFormatPreferenceExport(t *testing.T) {
	t.Parallel()

	// Without corrected negative feedback (no Rejected response), FormatPreference must fail closed.
	var emptyBuf bytes.Buffer
	err := Export([]DatasetEntry{
		{Instruction: "q1", Output: "a1", Category: "conversation"},
	}, FormatPreference, &emptyBuf)
	if err == nil {
		t.Fatal("expected FormatPreference export to fail when no entries carry Rejected responses")
	}

	// With corrected negative feedback, FormatPreference emits valid {"prompt","chosen","rejected"} JSONL.
	var pairBuf bytes.Buffer
	err = Export([]DatasetEntry{
		{Instruction: "q1", Output: "approved", Category: "conversation"},
		{Instruction: "q2", Output: "better answer", Rejected: "hallucinated answer", Category: "correction"},
	}, FormatPreference, &pairBuf)
	if err != nil {
		t.Fatalf("Export(FormatPreference) failed: %v", err)
	}
	var got PreferencePair
	if err := json.Unmarshal(bytes.TrimSpace(pairBuf.Bytes()), &got); err != nil {
		t.Fatalf("unmarshal preference JSONL: %v", err)
	}
	if got.Prompt != "q2" || got.Chosen != "better answer" || got.Rejected != "hallucinated answer" {
		t.Fatalf("unexpected preference pair: %+v", got)
	}
}

func TestDefaultOutputModelColonProducesWindowsSafeGGUFFilename(t *testing.T) {
	t.Parallel()

	cfg := DefaultTrainingConfig()
	if !strings.Contains(cfg.OutputModel, ":") {
		t.Fatalf("expected DefaultTrainingConfig().OutputModel to hold model:tag colon, got %q", cfg.OutputModel)
	}
	stem := SafeModelFilenameStem(cfg.OutputModel)
	if stem != "rigrun-elite-v1" {
		t.Fatalf("SafeModelFilenameStem(%q) = %q, want rigrun-elite-v1", cfg.OutputModel, stem)
	}

	outDir := t.TempDir()
	ggufPath := filepath.Join(outDir, stem+"-"+cfg.Quantize+".gguf")
	if err := os.WriteFile(ggufPath, []byte("GGUF-stub"), 0o600); err != nil {
		t.Fatalf("WriteFile(%q) failed on host filesystem: %v", ggufPath, err)
	}
	matches, err := filepath.Glob(filepath.Join(outDir, "*.gguf"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("Glob(*.gguf) = %v (err=%v), want 1 match", matches, err)
	}
}
