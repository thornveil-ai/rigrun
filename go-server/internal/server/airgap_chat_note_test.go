// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"strings"
	"testing"
)

// With Air-gapped mode on, a chat turn that asked for a web search was answered
// from memory as though the search had run. The model has to be told.
func TestAirGappedChatNoteIsInjectedOnceAndLast(t *testing.T) {
	req := ChatCompletionRequest{Messages: []ChatMessage{
		{Role: "system", Content: "You are a helpful assistant."},
		{Role: "system", Content: "## Relevant Context\nAn earlier answer said the latest release is 1.23."},
		{Role: "user", Content: "Search the web for the latest Go release."},
	}}
	injectAirGappedChatWithheldNote(&req)
	injectAirGappedChatWithheldNote(&req)

	if len(req.Messages) != 3 {
		t.Fatalf("message count changed: %d", len(req.Messages))
	}
	if strings.Contains(req.Messages[0].Content, airGappedChatWithheldNote) {
		t.Error("the note went into the first system message, above recalled context")
	}
	last := req.Messages[1].Content
	if !strings.HasSuffix(last, airGappedChatWithheldNote) {
		t.Errorf("the note is not the last thing the model reads before the user turn: %q", last)
	}
	if strings.Count(last, airGappedChatWithheldNote) != 1 {
		t.Error("the note was added twice")
	}
	if !strings.HasPrefix(last, "## Relevant Context") {
		t.Error("the existing system content was lost")
	}
}

func TestAirGappedChatNoteIsPrependedWhenThereIsNoSystemMessage(t *testing.T) {
	req := ChatCompletionRequest{Messages: []ChatMessage{
		{Role: "user", Content: "look up online who won"},
	}}
	injectAirGappedChatWithheldNote(&req)
	if len(req.Messages) != 2 || req.Messages[0].Role != "system" || req.Messages[0].Content != airGappedChatWithheldNote {
		t.Fatalf("want one system message carrying the note first, got %+v", req.Messages)
	}
	if req.Messages[1].Role != "user" {
		t.Error("the user turn moved")
	}
}

func TestAirGappedChatNoteLeavesTheTitleGeneratorAlone(t *testing.T) {
	req := ChatCompletionRequest{Messages: []ChatMessage{
		{Role: "system", Content: "You are a title generator."},
		{Role: "user", Content: "Search the web for the latest Go release."},
	}}
	injectAirGappedChatWithheldNote(&req)
	if strings.Contains(req.Messages[0].Content, airGappedChatWithheldNote) {
		t.Error("the background title request was given the note")
	}
}

// The note says what the model must admit and what it must not claim. These are
// the words the fix depends on; a rewrite that drops one of them is a
// regression even if everything still compiles.
func TestAirGappedChatNoteSaysWhatMatters(t *testing.T) {
	for _, must := range []string{
		"offline by choice",
		"nothing was searched",
		"Start your reply",
		"may be out of date",
		"latest",
		"Never pretend",
	} {
		if !strings.Contains(airGappedChatWithheldNote, must) {
			t.Errorf("the note no longer contains %q", must)
		}
	}
}

// The injector is only useful if the chat path calls it on the turns it flags
// to the window. Read the call site.
func TestChatPathInjectsTheAirGappedNoteWhereItSetsTheFlag(t *testing.T) {
	src, err := os.ReadFile("server.go")
	if err != nil {
		t.Fatalf("read server.go: %v", err)
	}
	text := strings.ReplaceAll(string(src), "\r\n", "\n")
	at := strings.Index(text, "airGappedWithheld := ")
	if at < 0 {
		t.Fatal("could not find where the chat path decides airGappedWithheld")
	}
	window := text[at:]
	if len(window) > 600 {
		window = window[:600]
	}
	if !strings.Contains(window, "if airGappedWithheld {") || !strings.Contains(window, "injectAirGappedChatWithheldNote(&req)") {
		t.Error("the chat path flags the turn for the window but no longer tells the model")
	}
}
