// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// FINISH.md P3-73 / P3-479 — 52V.
//
// "Voice has never worked on any shipped build, cannot be enabled by any
// means, and a signed ADR says otherwise."
//
// Wave 50 confirmed every clause of that against a real backend and pinned the
// accident into a posture with a test that failed the moment whisper acquired
// a knob. This is the other side of that pin: whisper HAS a knob now, and
// these are the assertions that make it real rather than another declared type
// nobody assigned.
//
// Each test below fails if the corresponding half of the wire is cut. The
// falsification runs are recorded in _private_docs/FEATURE-ROUNDTRIP.md.

// THE SWITCH EXISTS, AND IT IS THE ONE THE FILE AND THE ENVIRONMENT WRITE

// TestWhisperIsConfigurableFromTheEnvironment drives the real config loader.
//
// It is the direct refutation of P3-73's central finding -- "no `whisper`
// section in config.example.toml, no `RIGRUN_WHISPER_*` env var anywhere in
// the tree, and `cmd/serve` never reads the TOML loader" -- through the code
// path cmd/serve actually uses, rather than by grepping for the word.
func TestWhisperIsConfigurableFromTheEnvironment(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	engineDir := t.TempDir()
	binary := transcribingWhisper(t, engineDir)
	models := whisperModel(t, engineDir, "base.en")

	t.Setenv("RIGRUN_WHISPER_ENABLED", "1")
	t.Setenv("RIGRUN_WHISPER_ENGINE", "local")
	t.Setenv("RIGRUN_WHISPER_BINARY", binary)
	t.Setenv("RIGRUN_WHISPER_MODEL_DIR", models)
	t.Setenv("RIGRUN_WHISPER_MODEL", "base.en")

	loaded, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	if !loaded.Whisper.Enabled {
		t.Fatalf("RIGRUN_WHISPER_ENABLED=1 did not enable whisper; the environment override is not wired")
	}

	// And the server-side translation of it resolves to something runnable.
	res := ResolveWhisper(WhisperConfigFromFile(loaded.Whisper, ""))
	if !res.Ready {
		t.Fatalf("a configured engine and model did not resolve as ready: %s", res.Reason)
	}
	if res.BinaryPath != binary {
		t.Errorf("resolved binary %q, configured %q", res.BinaryPath, binary)
	}
}

// TestWhisperOffByDefaultIsADecisionNotAnAccident.
//
// P3-479's whole point: the safe outcome was reached by an unassigned struct
// field, and it would have been reached identically if the field had been
// wired to true. Off is now a DEFAULT -- something Default() states -- and
// that is what this pins.
func TestWhisperOffByDefaultIsADecisionNotAnAccident(t *testing.T) {
	d := config.Default()
	if d.Whisper.Enabled {
		t.Fatalf("voice is on by default")
	}
	if d.Whisper.Engine != config.WhisperEngineLocal {
		t.Errorf("the default engine is %q; the default must be the one that does not upload the recording", d.Whisper.Engine)
	}

	// Off means the health key is ABSENT, not present-and-false: the desktop
	// reads an absent key as a determinate no and renders no microphone.
	s := newTestServerWithWhisper(t, WhisperConfigFromFile(d.Whisper, ""))
	if health := healthBody(t, s); health.Whisper != nil {
		t.Errorf("a default configuration advertised a whisper key: %+v", health.Whisper)
	}
}

// ENABLED AND BROKEN IS A THIRD STATE, AND IT SAYS SO

// TestSwitchedOnAndUnrunnableIsRefusedAtTheMomentItIsSet.
//
// The alternative -- accept it, store it, report "disabled" afterwards --
// leaves a user looking at a toggle they just switched on and a composer with
// no microphone in it. The toggle would be lying about its own state.
func TestSwitchedOnAndUnrunnableIsRefusedAtTheMomentItIsSet(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	s := NewServer(0)
	w := putVoiceConfig(t, s, `{"enabled":true,"binary_path":"`+jsonPath(filepath.Join(t.TempDir(), "nope"))+`"}`)

	if w.Code != http.StatusConflict {
		t.Fatalf("turning voice on with no engine answered %d; it must be refused at the moment it is made, with the reason: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "Settings") {
		t.Errorf("the refusal names no in-app destination (P0-194): %s", w.Body.String())
	}
	if _, res := s.WhisperState(); res.Ready {
		t.Errorf("a refused configuration was applied anyway")
	}
}

// TestTheRefusalNeverHandsOutHomework.
//
// P0-194 is a class, not four strings. Every sentence ResolveWhisper can
// produce is user-facing -- it reaches the composer's inert microphone, the
// settings panel and the 503 body -- so none of them may instruct anyone to
// open a terminal, run a command or visit a site.
func TestTheRefusalNeverHandsOutHomework(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	missing := filepath.Join(t.TempDir(), "absent")
	cases := []*WhisperConfig{
		{Enabled: true},
		{Enabled: true, BinaryPath: missing},
		{Enabled: true, BinaryPath: transcribingWhisper(t, t.TempDir()), ModelDir: t.TempDir(), Model: "base.en"},
		{Enabled: true, UseOpenAI: true},
	}

	// The shapes this product has already been caught shipping: a URL, a shell
	// command, a file to go and hand-edit.
	//
	// THE FIRST OUTPUT OF A NEW GATE IS A CLAIM ABOUT THE GATE (Wave 37). This
	// list originally carried "> " as a shell-prompt marker and it fired on
	// every single reason -- because the in-app destination those reasons are
	// required to name is spelled "Settings -> Voice". The gate was failing
	// the thing it exists to require. Shell prompts are matched as "$ " only.
	banned := []string{"http://", "https://", ".com", "terminal", "config.toml", "npm ", "curl ", "git clone", "$ "}

	for _, cfg := range cases {
		res := ResolveWhisper(cfg)
		if res.Ready {
			continue
		}
		if strings.TrimSpace(res.Reason) == "" {
			t.Errorf("an unusable configuration produced no reason at all: %+v", cfg)
			continue
		}
		lower := strings.ToLower(res.Reason)
		for _, b := range banned {
			if strings.Contains(lower, b) {
				t.Errorf("a voice refusal hands the user homework (%q): %s", b, res.Reason)
			}
		}
		if !strings.Contains(res.Reason, "Settings") {
			t.Errorf("a voice refusal names no in-app destination: %s", res.Reason)
		}
	}
}

func TestResolveWhisperNamesCapabilitiesVoiceInput(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	missing := filepath.Join(t.TempDir(), "absent")
	cases := []*WhisperConfig{
		{Enabled: true},
		{Enabled: true, BinaryPath: missing},
		{Enabled: true, BinaryPath: transcribingWhisper(t, t.TempDir()), ModelDir: t.TempDir(), Model: "base.en"},
		{Enabled: true, UseOpenAI: true},
	}

	for i, cfg := range cases {
		res := ResolveWhisper(cfg)
		if res.Ready {
			t.Fatalf("case %d unexpectedly ready", i)
		}
		if !strings.Contains(res.Reason, "Settings > Capabilities > Voice input") {
			t.Errorf("case %d reason missing real Settings path: %s", i, res.Reason)
		}
		if strings.Contains(res.Reason, "Settings -> Voice") {
			t.Errorf("case %d reason still names nonexistent Settings -> Voice: %s", i, res.Reason)
		}
	}
}

// THE CONTAINER, WHICH IS BLOCKER 3

// TestLocalTranscriptionRefusesAWebmUploadByName.
//
// P3-76: "the client records audio/webm;codecs=opus and nothing transcodes
// it". The renderer converts to 16 kHz mono WAV now (voice-service.ts
// toWavPcm16Mono). This is the other half of that contract: if the conversion
// ever regresses, the failure has to say SO, not hand a Matroska file to a
// binary that reads WAV and surface its stderr.
func TestLocalTranscriptionRefusesAWebmUploadByName(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv(envutil.DataDirEnvVar, dataDir)

	s := newTestServerWithWhisper(t, runnableWhisper(t))

	// The EBML magic every WebM file starts with.
	webm := append([]byte{0x1A, 0x45, 0xDF, 0xA3}, []byte("...matroska...")...)
	body, ct := createAudioMultipart(t, "recording.webm", webm)
	req := httptest.NewRequest("POST", "/v1/audio/transcribe", body)
	req.Header.Set("Content-Type", ct)
	w := httptest.NewRecorder()
	s.handleTranscribeAudio(w, req)

	if w.Code == http.StatusOK {
		t.Fatalf("a WebM/Opus upload was accepted for on-device transcription; whisper.cpp reads WAV: %s", w.Body.String())
	}

	// 400, NOT 500, and the falsification run is why this line exists. The
	// refusal was correct and specific and then went out through
	// ProblemServerInternal, which redacts its detail to "An internal error
	// occurred. Please try again later." -- so the useful sentence reached the
	// log and not the sender. A container mismatch is the CALLER'S fact: they
	// sent the wrong kind of file, and they can act on being told so.
	if w.Code != http.StatusBadRequest {
		t.Errorf("a wrong-container upload answered %d; an internal-error code redacts the reason and makes a transcode regression look like a broken engine: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "WebM") {
		t.Errorf("the refusal does not name the container, so a transcode regression looks like an engine failure: %s", w.Body.String())
	}
}

// TestDurationIsReadFromTheWavHeaderNotGuessedFromTheSize.
//
// P3-76 again: `fileSize / (16000*2)` was a raw-PCM formula applied to
// compressed Opus and reported to the client as a fact. One second of real
// 16 kHz mono PCM must report one second.
func TestDurationIsReadFromTheWavHeaderNotGuessedFromTheSize(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "one-second.wav")
	if err := os.WriteFile(path, oneSecondWav(), 0o600); err != nil {
		t.Fatalf("writing the fixture: %v", err)
	}

	secs, err := wavDurationSecs(path)
	if err != nil {
		t.Fatalf("wavDurationSecs: %v", err)
	}
	if secs < 0.99 || secs > 1.01 {
		t.Errorf("one second of 16 kHz mono PCM was reported as %.3fs", secs)
	}
}

// oneSecondWav builds a canonical 16 kHz mono 16-bit WAV of exactly one second
// of silence -- the same bytes encodeWavPcm16Mono produces in the renderer.
func oneSecondWav() []byte {
	const rate = 16000
	data := make([]byte, rate*2)
	header := []byte("RIFF")
	put32 := func(v uint32) { header = append(header, byte(v), byte(v>>8), byte(v>>16), byte(v>>24)) }
	put16 := func(v uint16) { header = append(header, byte(v), byte(v>>8)) }
	put32(uint32(36 + len(data)))
	header = append(header, []byte("WAVEfmt ")...)
	put32(16)
	put16(1)
	put16(1)
	put32(rate)
	put32(rate * 2)
	put16(2)
	put16(16)
	header = append(header, []byte("data")...)
	put32(uint32(len(data)))
	return append(header, data...)
}

// THE ROUND TRIP, END TO END, THROUGH THE REAL ROUTES

// TestVoiceGoesFromOffToTranscribingThroughTheHTTPSurfaceAlone.
//
// The claim P3-73 asks for is "voice can be enabled by a documented mechanism,
// verified by a real transcription". This drives that mechanism and nothing
// else: the server starts with voice off, the settings endpoint turns it on,
// /health flips to enabled, and a recording posted to the transcribe route
// comes back as text. No struct fields are written by hand.
//
// The ENGINE is a stand-in, and that is stated rather than hidden: this proves
// every line of RigRun's own path -- configuration, resolution, health,
// routing, containment, the argument vector, the response -- and does not
// prove whisper.cpp's speech recognition, which is a third party's job. See
// FEATURE-ROUNDTRIP.md for the live run.
func TestVoiceGoesFromOffToTranscribingThroughTheHTTPSurfaceAlone(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	engineDir := t.TempDir()
	binary := transcribingWhisper(t, engineDir)
	whisperModel(t, engineDir, "base.en")

	s := NewServer(0)

	// 1. Off. No whisper key at all.
	if health := healthBody(t, s); health.Whisper != nil {
		t.Fatalf("a fresh server advertised whisper: %+v", health.Whisper)
	}

	// 2. Turn it on through the endpoint the settings panel calls.
	body := `{"enabled":true,"engine":"local","model":"base.en","binary_path":"` +
		jsonPath(binary) + `","model_dir":"` + jsonPath(engineDir) + `"}`
	w := putVoiceConfig(t, s, body)
	if w.Code != http.StatusOK {
		t.Fatalf("PUT /v1/voice/config answered %d: %s", w.Code, w.Body.String())
	}

	// 3. /health now says enabled -- which is the exact field the desktop
	// branches on to render the microphone, and the field no backend had ever
	// sent.
	health := healthBody(t, s)
	if health.Whisper == nil || health.Whisper.Status != "enabled" {
		t.Fatalf("after enabling, /health reports %+v; the microphone is behind whisper.status == \"enabled\"", health.Whisper)
	}

	// 4. And a recording transcribes.
	got := postAudio(t, s, "")
	if got.Code != http.StatusOK {
		t.Fatalf("transcription answered %d: %s", got.Code, got.Body.String())
	}
	var out TranscriptionResponse
	if err := json.Unmarshal(got.Body.Bytes(), &out); err != nil {
		t.Fatalf("decoding the transcription: %v (%s)", err, got.Body.String())
	}
	if !strings.Contains(out.Text, "transcript-of-the-recording") {
		t.Fatalf("the round trip produced %q", out.Text)
	}
}

// HELPERS

func healthBody(t *testing.T, s *Server) HealthResponse {
	t.Helper()
	req := httptest.NewRequest("GET", "/health", nil)
	w := httptest.NewRecorder()
	s.handleHealth(w, req)
	var health HealthResponse
	if err := json.Unmarshal(w.Body.Bytes(), &health); err != nil {
		t.Fatalf("decoding /health: %v (%s)", err, w.Body.String())
	}
	return health
}

func putVoiceConfig(t *testing.T, s *Server, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("PUT", "/v1/voice/config", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.handlePutVoiceConfig(w, req)
	return w
}

// jsonPath escapes a filesystem path for embedding in a JSON string literal.
// Windows paths are full of backslashes and an unescaped one silently changes
// the value -- which would make this test assert against a path nobody meant.
func jsonPath(p string) string {
	b, err := json.Marshal(p)
	if err != nil {
		return p
	}
	return strings.Trim(string(b), `"`)
}

// THE CONSTRUCTOR, WHICH IS THE PATH NO UNIT TEST TOOK

// TestNewServerWithConfigReturnsWithWhisperWired is the regression test for a
// defect that bricked startup for every user and was invisible to every gate.
//
// SetWhisperConfig took s.mu. NewServerWithConfig holds s.mu for its whole
// body and called it. Go's sync.Mutex is not reentrant, so the constructor
// blocked on itself and never returned: the server sat at
// BOOT_PHASE | building-routes forever and the desktop showed "Starting the
// API" permanently. It fired unconditionally -- WhisperConfigFromFile always
// returns a non-nil pointer -- so it was every user, every run, not only
// people who had configured voice.
//
// WHY NOTHING CAUGHT IT, which is the part worth keeping. `go build` passed.
// The unit suite passed, this package's included, because every existing test
// builds a Server with NewServer(0) and then calls SetWhisperConfig -- the
// path with NO lock held. Nothing in the unit suite went through
// NewServerWithConfig with a whisper config at all, so the only instrument
// that could see it was the boot-gate e2e in cmd/serve, which takes four
// minutes to fail and is not what anybody runs while iterating.
//
// So this test takes the constructor path deliberately, and it TIMES OUT
// rather than hanging: a deadlocked constructor must fail a test, not stall a
// suite until CI kills it with no attribution.
func TestNewServerWithConfigReturnsWithWhisperWired(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	cfg := ServerConfig{WhisperConfig: runnableWhisper(t)}

	done := make(chan *Server, 1)
	go func() {
		done <- NewServerWithConfig(0, cfg)
	}()

	select {
	case s := <-done:
		// And it actually wired it, so this cannot pass by the constructor
		// having quietly stopped doing the work.
		if _, res := s.WhisperState(); !res.Ready {
			t.Fatalf("the constructor returned but did not wire whisper: %+v", res)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("NewServerWithConfig did not return within 10s with a whisper config set.\n\n" +
			"This is a self-deadlock: the constructor holds s.mu for its whole body, and it is " +
			"calling something that takes s.mu again. Go mutexes are not reentrant. Live, the " +
			"server never leaves BOOT_PHASE | building-routes and the desktop shows " +
			"\"Starting the API\" forever, for every user, on every run.")
	}
}

// TestNewServerWithConfigReturnsWithEveryOptionalDependencySet widens the same
// guard past voice.
//
// The specific bug was whisper's. The CLASS is "a constructor that holds a lock
// calls a public setter that takes it", and this constructor has thirty-odd
// branches any of which could acquire one tomorrow. A test that only ever
// passes WhisperConfig would go green against the next instance.
func TestNewServerWithConfigReturnsWithEveryOptionalDependencySet(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	cfg := ServerConfig{
		WhisperConfig:   runnableWhisper(t),
		FileStoragePath: t.TempDir(),
		VisionModel:     "test-vision",
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = NewServerWithConfig(0, cfg)
	}()

	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatalf("NewServerWithConfig did not return within 10s. Something it calls while holding " +
			"s.mu takes s.mu again; Go mutexes are not reentrant and the server will never boot.")
	}
}
