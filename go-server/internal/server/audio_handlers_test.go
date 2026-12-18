// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// =============================================================================
// TEST HELPERS
// =============================================================================

// newTestServerWithWhisper creates a test server with whisper configured.
func newTestServerWithWhisper(t *testing.T, cfg *WhisperConfig) *Server {
	t.Helper()
	s := NewServer(0)
	// SetWhisperConfig, not a raw field write. P3-479: the configuration and
	// the RESOLUTION of it (is there an engine, is there a model) must be
	// written in one place, because /health reports the resolution and
	// handleTranscribeAudio refuses on it. A test that set only the field
	// would exercise a state the server cannot be in.
	s.SetWhisperConfig(cfg)
	return s
}

// runnableWhisper is a whisper configuration that RESOLVES -- a stand-in
// binary that exists and a model file that exists -- so the handler gets past
// the availability gate and the test can assert what it is actually about.
//
// It transcribes to a fixed string. Tests that need a different behaviour
// build their own with standInWhisper.
func runnableWhisper(t *testing.T) *WhisperConfig {
	t.Helper()
	dir := t.TempDir()
	return &WhisperConfig{
		Enabled:    true,
		BinaryPath: transcribingWhisper(t, dir),
		ModelDir:   whisperModel(t, dir, "base.en"),
		Model:      "base.en",
	}
}

// createAudioMultipart creates a multipart form body with an "audio" field.
func createAudioMultipart(t *testing.T, filename string, data []byte) (*bytes.Buffer, string) {
	t.Helper()

	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)

	part, err := writer.CreateFormFile("audio", filename)
	if err != nil {
		t.Fatalf("CreateFormFile: %v", err)
	}
	part.Write(data)
	writer.Close()

	return body, writer.FormDataContentType()
}

// =============================================================================
// TESTS
// =============================================================================

func TestHandleTranscribeAudio_MissingFile(t *testing.T) {
	t.Parallel()

	s := newTestServerWithWhisper(t, runnableWhisper(t))

	// Send a multipart form without the "audio" field
	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	writer.WriteField("language", "en")
	writer.Close()

	req := httptest.NewRequest("POST", "/v1/audio/transcribe", body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	w := httptest.NewRecorder()

	s.handleTranscribeAudio(w, req)

	resp := w.Result()
	if resp.StatusCode != http.StatusBadRequest {
		respBody, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 400, got %d: %s", resp.StatusCode, string(respBody))
	}

	var problem ProblemDetails
	json.NewDecoder(resp.Body).Decode(&problem)
	if problem.Status != 400 {
		t.Errorf("expected problem status 400, got %d", problem.Status)
	}
}

func TestHandleTranscribeAudio_TooLarge(t *testing.T) {
	t.Parallel()

	s := newTestServerWithWhisper(t, runnableWhisper(t))

	// Create a body that exceeds 25MB
	// We use a reader that pretends to be large rather than allocating 26MB
	largeData := make([]byte, MaxAudioUploadSize+1024)
	body, ct := createAudioMultipart(t, "large.wav", largeData)

	req := httptest.NewRequest("POST", "/v1/audio/transcribe", body)
	req.Header.Set("Content-Type", ct)
	w := httptest.NewRecorder()

	s.handleTranscribeAudio(w, req)

	resp := w.Result()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		respBody, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 413, got %d: %s", resp.StatusCode, string(respBody))
	}
}

func TestHandleTranscribeAudio_ValidUpload(t *testing.T) {
	t.Parallel()

	// A CONFIGURED engine that FAILS when it runs.
	//
	// This used to point BinaryPath at /nonexistent/whisper and assert 500.
	// That configuration is now refused before the request is parsed at all
	// (503, naming the missing engine), which is the P3-479 fix working -- so
	// the test would have been asserting the old silent-acceptance behaviour.
	// The thing it is really about is that the request FLOW works and the
	// failure surfaces at the transcription step, so the engine exists and
	// exits non-zero instead.
	dir := t.TempDir()
	s := newTestServerWithWhisper(t, &WhisperConfig{
		Enabled:    true,
		BinaryPath: failingWhisper(t, dir),
		ModelDir:   whisperModel(t, dir, "base.en"),
		Model:      "base.en",
	})

	// RIFF, because the local engine reads WAV and the handler refuses
	// anything else BY NAME (P3-76 blocker 3). "fake audio data" would now be
	// rejected as a non-WAV container, which is a different 500 than the one
	// this test is about.
	body, ct := createAudioMultipart(t, "test.wav", []byte("RIFF....fake pcm...."))

	req := httptest.NewRequest("POST", "/v1/audio/transcribe", body)
	req.Header.Set("Content-Type", ct)
	w := httptest.NewRecorder()

	s.handleTranscribeAudio(w, req)

	resp := w.Result()
	// Should get past validation (not 400/413) and fail at transcription (500).
	if resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusRequestEntityTooLarge {
		respBody, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected non-validation error, got %d: %s", resp.StatusCode, string(respBody))
	}
	if resp.StatusCode != http.StatusInternalServerError {
		respBody, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 500 (the engine ran and failed), got %d: %s", resp.StatusCode, string(respBody))
	}
}

// TestTranscribeRefusesAnEngineThatIsNotThere replaces
// TestTranscribeLocal_BinaryNotFound, which drove transcribeLocal directly with
// a path that does not exist and asserted "whisper binary failed".
//
// P3-479 changed what that configuration MEANS. A binary that is not there is
// no longer something the request path discovers by exec'ing it and reporting
// a subprocess error -- it is a configuration that does not resolve, so the
// handler refuses with 503 and a sentence naming the missing piece. Asserting
// the old behaviour would be asserting that a broken setting is discovered by
// the user instead of by the server.
func TestTranscribeRefusesAnEngineThatIsNotThere(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	s := newTestServerWithWhisper(t, &WhisperConfig{
		Enabled:    true,
		BinaryPath: filepath.Join(t.TempDir(), "no-such-whisper"),
		ModelDir:   t.TempDir(),
		Model:      "base.en",
	})

	w := postAudio(t, s, "")
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("a transcription request against a missing engine answered %d; a configuration that cannot run must be refused by name, not discovered by exec'ing it: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "Settings") {
		t.Errorf("the refusal does not point at an in-app destination, so the user has nowhere to go (P0-194): %s", w.Body.String())
	}
}

func TestWhisperHealthStatus(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name       string
		config     *WhisperConfig
		build      func(t *testing.T) *WhisperConfig
		wantField  bool
		wantStatus string
		wantMode   string
		wantReason bool
	}{
		{
			name:      "no config",
			config:    nil,
			wantField: false,
		},
		{
			name:      "disabled",
			config:    &WhisperConfig{Enabled: false},
			wantField: false,
		},
		{
			// A LOCAL ENGINE THAT IS REALLY THERE. This case used to point at
			// /usr/bin/whisper -- a path that does not exist on the machine
			// running the test -- and assert "enabled". That is the P3-479
			// defect stated as an assertion: "somebody switched it on" and
			// "it can run" were the same fact, so the test agreed with a
			// health endpoint advertising a capability the request path would
			// have refused.
			name:       "enabled local with a real engine and model",
			build:      runnableWhisper,
			wantField:  true,
			wantStatus: "enabled",
			wantMode:   "local",
		},
		{
			// THE STATE THAT DID NOT EXIST BEFORE THERE WAS A SWITCH.
			name: "switched on with no engine reports disabled WITH a reason",
			config: &WhisperConfig{
				Enabled:    true,
				BinaryPath: string(filepath.Separator) + "no-such-whisper-anywhere",
				ModelDir:   string(filepath.Separator) + "no-such-models",
				Model:      "base.en",
			},
			wantField:  true,
			wantStatus: "disabled",
			wantMode:   "local",
			wantReason: true,
		},
		{
			name: "enabled openai",
			config: &WhisperConfig{
				Enabled:      true,
				UseOpenAI:    true,
				OpenAIAPIKey: "sk-test",
				Model:        "whisper-1",
			},
			wantField:  true,
			wantStatus: "enabled",
			wantMode:   "openai",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			cfg := tt.config
			if tt.build != nil {
				cfg = tt.build(t)
			}
			s := newTestServerWithWhisper(t, cfg)

			req := httptest.NewRequest("GET", "/health", nil)
			w := httptest.NewRecorder()

			s.handleHealth(w, req)

			resp := w.Result()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("expected 200, got %d", resp.StatusCode)
			}

			var health HealthResponse
			json.NewDecoder(resp.Body).Decode(&health)

			if tt.wantField {
				if health.Whisper == nil {
					t.Fatal("expected whisper field in health response, got nil")
				}
				if health.Whisper.Status != tt.wantStatus {
					t.Errorf("expected whisper status %q, got %q", tt.wantStatus, health.Whisper.Status)
				}
				if health.Whisper.Mode != tt.wantMode {
					t.Errorf("expected whisper mode %q, got %q", tt.wantMode, health.Whisper.Mode)
				}
				// P3-479: a "disabled" that was ASKED FOR must say which part
				// is missing. Without the reason it is indistinguishable from
				// a feature nobody turned on, which is the silence this whole
				// row is about.
				if tt.wantReason && strings.TrimSpace(health.Whisper.Reason) == "" {
					t.Errorf("whisper reports %q with no reason; a switch that is on and broken has to say why", health.Whisper.Status)
				}
				if !tt.wantReason && health.Whisper.Reason != "" {
					t.Errorf("whisper reports a reason on a working configuration: %q", health.Whisper.Reason)
				}
			} else {
				if health.Whisper != nil {
					t.Errorf("expected no whisper field, got %+v", health.Whisper)
				}
			}
		})
	}
}

func TestHandleTranscribeAudio_NotConfigured(t *testing.T) {
	t.Parallel()

	s := NewServer(0)
	// No whisper config set

	body, ct := createAudioMultipart(t, "test.wav", []byte("audio"))
	req := httptest.NewRequest("POST", "/v1/audio/transcribe", body)
	req.Header.Set("Content-Type", ct)
	w := httptest.NewRecorder()

	s.handleTranscribeAudio(w, req)

	resp := w.Result()
	if resp.StatusCode != http.StatusServiceUnavailable {
		respBody, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 503, got %d: %s", resp.StatusCode, string(respBody))
	}
}
