// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// P0-238. Research ran twelve minutes, read 157 sources, reported all five
// stages complete, and persisted a ZERO-BYTE report while the chat message told
// the user to go and read it.
//
// The whole chain starts here: every LLM call in this package treated an EMPTY
// completion as a success, because `("", nil)` is indistinguishable from a
// successful answer to a Go caller. The JSON call sites caught it by accident
// (planner.go records the symptom verbatim); the two calls that produce the
// REPORT parse nothing, so an empty completion became an empty report.
//
// These tests fail if nonEmptyCompletion is removed from any chat entry point,
// or if either pipeline exit is allowed to return a Report with no Content.

// emptyChat is the exact failure observed in the field: a reasoning model that
// spends its whole token budget thinking and emits no visible content.
func emptyChat(context.Context, string, []llm.Message, *llm.Options, string) (string, error) {
	return "", nil
}

func emptyReportPipeline() *Pipeline {
	return &Pipeline{
		PlanningModel: "gemma4:e4b",
		ReportModel:   "gemma4:e4b",
		ProseModel:    "gemma4:e4b",
		DigestModel:   "gemma4:e4b",
		Chat:          emptyChat,
	}
}

func threeDigests() []Digest {
	return []Digest{
		{Name: "Alpha", Summary: "alpha findings", SourceCount: 3},
		{Name: "Beta", Summary: "beta findings", SourceCount: 3},
		{Name: "Gamma", Summary: "gamma findings", SourceCount: 3},
		{Name: "Delta", Summary: "delta findings", SourceCount: 3},
	}
}

func someSources() []Source {
	return []Source{
		{ID: 1, Title: "One", URL: "https://example.com/1", Domain: "example.com"},
		{ID: 2, Title: "Two", URL: "https://example.com/2", Domain: "example.com"},
	}
}

// The choke point itself. Both chat entry points must refuse a blank answer.
func TestEmptyCompletionIsAnErrorAtEveryChatEntryPoint(t *testing.T) {
	p := emptyReportPipeline()

	if got, err := p.invokeChat(context.Background(), "gemma4:e4b", []llm.Message{{Role: "user", Content: "hi"}}, nil, ""); err == nil {
		t.Fatalf("invokeChat accepted an empty completion as success (returned %q, nil)", got)
	} else if !errors.Is(err, ErrEmptyCompletion) {
		t.Fatalf("invokeChat error is not ErrEmptyCompletion: %v", err)
	}

	if got, err := p.ollamaChat(context.Background(), llm.ChatRequest{Model: "gemma4:e4b"}); err == nil {
		t.Fatalf("ollamaChat accepted an empty completion as success (returned %q, nil)", got)
	} else if !errors.Is(err, ErrEmptyCompletion) {
		t.Fatalf("ollamaChat error is not ErrEmptyCompletion: %v", err)
	}

	// Whitespace-only is the same thing wearing a costume.
	ws := &Pipeline{ReportModel: "m", Chat: func(context.Context, string, []llm.Message, *llm.Options, string) (string, error) {
		return "  \n\t ", nil
	}}
	if _, err := ws.ollamaChat(context.Background(), llm.ChatRequest{Model: "m"}); !errors.Is(err, ErrEmptyCompletion) {
		t.Fatalf("whitespace-only completion accepted: %v", err)
	}

	// And a real answer still passes through untouched.
	ok := &Pipeline{ReportModel: "m", Chat: func(context.Context, string, []llm.Message, *llm.Options, string) (string, error) {
		return "a real report", nil
	}}
	got, err := ok.ollamaChat(context.Background(), llm.ChatRequest{Model: "m"})
	if err != nil || got != "a real report" {
		t.Fatalf("non-empty completion was altered: %q / %v", got, err)
	}
}

// The single-shot report path: this is what returned ("", nil) in the field.
func TestSingleShotReportRefusesEmptyModelOutput(t *testing.T) {
	p := emptyReportPipeline()
	got, err := p.generateReportWithCitations(context.Background(), "Topic", threeDigests(), someSources())
	if err == nil {
		t.Fatalf("generateReportWithCitations returned success with %d chars of report", len(got))
	}
	if strings.TrimSpace(got) != "" {
		t.Fatalf("expected no content alongside the error, got %q", got)
	}
	if !errors.Is(err, ErrEmptyCompletion) {
		t.Fatalf("error is not ErrEmptyCompletion: %v", err)
	}
}

// The multi-pass path, which is what a deep run actually uses.
func TestMultiPassReportRefusesEmptyModelOutput(t *testing.T) {
	p := emptyReportPipeline()
	got, _, _, err := p.generateReportMultiPass(context.Background(), "Topic", threeDigests(), someSources(), time.Now())
	if err == nil {
		t.Fatalf("generateReportMultiPass returned success with %d chars of report", len(got))
	}
	if !errors.Is(err, ErrEmptyCompletion) {
		t.Fatalf("error is not ErrEmptyCompletion: %v", err)
	}
}

// A GeneratedSection with no prose must not be counted as a section that
// succeeded -- successCount is what decides whether the whole multi-pass run
// falls back, and an empty section inflated it.
func TestSectionGenerationRefusesEmptyModelOutput(t *testing.T) {
	p := emptyReportPipeline()
	sec, err := p.generateSection(context.Background(),
		OutlineSection{Title: "Alpha", Description: "d", DigestNames: []string{"Alpha"}},
		threeDigests()[:1], "[1] One (example.com)\n", 0, 1, time.Now())
	if err == nil {
		t.Fatalf("generateSection reported success for an empty completion (content %d chars)", len(sec.Content))
	}
	if sec == nil || sec.Error == nil {
		t.Fatalf("generateSection must mark the section as errored, got %+v", sec)
	}
}
