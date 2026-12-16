// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// Images reached this translator and did not leave it.
//
// MEASURED 2026-09-24. A PNG reading KUMQUAT on a purple triangle, uploaded
// through the composer and asked about twice, with different wording:
//
//	stored bytes vs original      byte-identical (sha256)
//	STREAM_IMAGE_RESOLVE          images=1
//	VISION_INJECT_OLLAMA          images=1
//	IMAGE_MODEL_PINNED            the vision gate approved this model
//	same image -> ollama direct   "Kumquat ... purple"           CORRECT
//	same image -> through RigRun  "Run, blue."                   WRONG
//	again, reworded               "reads 'Triangle' ... green"   WRONG, differently
//
// Two wrong answers, wrong in two different ways, so neither the response cache
// nor sampling luck. The active client is LlamaCppClient, which serialises
// through ollamaMessagesToOpenAI -- and that function copied Role and Content,
// carried ToolCalls on the very next line, and never mentioned Images.
//
// Every log line said images=1 right up to the discard. That is the part worth
// keeping: the instrumentation stopped one function short of the defect, so the
// trace read like success all the way down.

func TestOllamaMessagesToOpenAICarriesImages(t *testing.T) {
	// A real 1x1 PNG, so the media type is sniffed from genuine magic bytes
	// rather than from a string that happens to look like base64.
	pngB64 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

	t.Run("fast path, one system message", func(t *testing.T) {
		out := ollamaMessagesToOpenAI([]llm.Message{
			{Role: "system", Content: "be brief"},
			{Role: "user", Content: "what is this?", Images: []string{pngB64}},
		})
		if len(out) != 2 {
			t.Fatalf("want 2 messages, got %d", len(out))
		}
		if got := out[1].Images; len(got) != 1 || got[0] != pngB64 {
			t.Fatalf("user message lost its images: %#v", got)
		}
	})

	// This branch runs whenever two or more system messages lead the slice,
	// which the skills injection produces on ordinary turns -- so it is not the
	// rare path it looks like, and it dropped images exactly like the fast one.
	t.Run("consolidated path, two system messages", func(t *testing.T) {
		out := ollamaMessagesToOpenAI([]llm.Message{
			{Role: "system", Content: "be brief"},
			{Role: "system", Content: "skills: ..."},
			{Role: "user", Content: "what is this?", Images: []string{pngB64}},
		})
		last := out[len(out)-1]
		if last.Role != "user" {
			t.Fatalf("want the user message last, got %q", last.Role)
		}
		if got := last.Images; len(got) != 1 || got[0] != pngB64 {
			t.Fatalf("user message lost its images: %#v", got)
		}
	})

	t.Run("marshals as OpenAI multimodal parts", func(t *testing.T) {
		encoded, err := json.Marshal(openAIChatMsg{
			Role: "user", Content: "what is this?", Images: []string{pngB64},
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		var obj struct {
			Role    string `json:"role"`
			Content []struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				ImageURL struct {
					URL string `json:"url"`
				} `json:"image_url"`
			} `json:"content"`
		}
		if err := json.Unmarshal(encoded, &obj); err != nil {
			t.Fatalf("content is not an array of parts: %v -- %s", err, encoded)
		}
		if len(obj.Content) != 2 {
			t.Fatalf("want text + image parts, got %d: %s", len(obj.Content), encoded)
		}
		if obj.Content[0].Type != "text" || obj.Content[0].Text != "what is this?" {
			t.Fatalf("first part is not the prompt text: %s", encoded)
		}
		if obj.Content[1].Type != "image_url" {
			t.Fatalf("second part is not an image: %s", encoded)
		}
		// Sniffed, not assumed: the field carries base64 and no media type, so a
		// hardcoded image/png would put a JPEG on the wire under the wrong label.
		if !strings.HasPrefix(obj.Content[1].ImageURL.URL, "data:image/png;base64,") {
			t.Fatalf("media type was not sniffed from the bytes: %q",
				obj.Content[1].ImageURL.URL)
		}
		if !strings.HasSuffix(obj.Content[1].ImageURL.URL, pngB64) {
			t.Fatalf("image payload did not survive: %q", obj.Content[1].ImageURL.URL)
		}
	})

	// THE CONTROL. Every chat turn takes this path, and almost none of them
	// carry an image. With no images the wire bytes must be exactly what they
	// were before images existed here -- a plain string `content`.
	t.Run("no images is byte-identical to the old form", func(t *testing.T) {
		encoded, err := json.Marshal(openAIChatMsg{Role: "user", Content: "hello"})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(encoded, &obj); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		var asString string
		if err := json.Unmarshal(obj["content"], &asString); err != nil {
			t.Fatalf("content stopped being a plain string: %s", encoded)
		}
		if asString != "hello" {
			t.Fatalf("content changed: %q", asString)
		}
		if _, present := obj["images"]; present {
			t.Fatalf("images leaked onto the wire as its own field: %s", encoded)
		}
	})

	t.Run("undecodable prefix does not claim an image type", func(t *testing.T) {
		got := imageDataURI("!!!!not base64!!!!")
		if !strings.HasPrefix(got, "data:application/octet-stream;base64,") {
			t.Fatalf("guessed a media type it could not verify: %q", got)
		}
	})

	t.Run("a JPEG is not labelled as a PNG", func(t *testing.T) {
		// Minimal JPEG magic: FF D8 FF E0 ... enough for DetectContentType.
		jpeg := base64.StdEncoding.EncodeToString(append(
			[]byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F'},
			make([]byte, 40)...))
		if got := imageDataURI(jpeg); !strings.HasPrefix(got, "data:image/jpeg;base64,") {
			t.Fatalf("want image/jpeg, got %q", got[:40])
		}
	})
}
