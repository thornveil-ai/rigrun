// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// P0-82. Transcripts of audio the ADR itself calls potentially-CUI accumulated
// permanently, outside the directory RIGRUN_DATA_DIR governs.
//
// Two defects, and the second is the one that bites:
//
//   - os.CreateTemp("", ...) resolves %TEMP%/$TMPDIR, so a redirected data
//     directory did not contain the recording.
//   - transcribeLocal passes --output-txt, so whisper.cpp writes
//     <audiofile>.txt BESIDE the audio, and the deferred cleanup removed
//     exactly tmpFile.Name(). The AUDIO was removed. The TRANSCRIPT -- the
//     artefact that is readable without a decoder -- was the one that stayed,
//     one per request, forever.
//
// These drive the real handler through the real local-whisper path with a
// stand-in binary that behaves the way whisper.cpp does under --output-txt.

// standInWhisper writes a script into dir and returns its path.
//
// It reads the audio path POSITIONALLY (argument 6) because transcribeLocal
// builds a fixed argument vector: -m <model> -l <lang> -f <audio>
// --no-timestamps --output-txt. A script rather than a compiled helper so the
// test costs no build; two spellings because os/exec runs .bat on Windows and
// needs a shebang everywhere else.
func standInWhisper(t *testing.T, dir, name, winBody, unixBody string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		path := filepath.Join(dir, name+".bat")
		if err := os.WriteFile(path, []byte(winBody), 0o700); err != nil {
			t.Fatalf("writing the stand-in whisper: %v", err)
		}
		return path
	}
	path := filepath.Join(dir, name+".sh")
	if err := os.WriteFile(path, []byte(unixBody), 0o700); err != nil {
		t.Fatalf("writing the stand-in whisper: %v", err)
	}
	return path
}

// transcribingWhisper writes a transcript beside its input, exactly as
// whisper.cpp does under --output-txt, and prints it to stdout.
func transcribingWhisper(t *testing.T, dir string) string {
	t.Helper()
	return standInWhisper(t, dir, "fake-whisper",
		"@echo off\r\necho transcript-of-the-recording> \"%~6.txt\"\r\necho transcript-of-the-recording\r\n",
		"#!/bin/sh\nprintf 'transcript-of-the-recording\\n' > \"$6.txt\"\nprintf 'transcript-of-the-recording\\n'\n")
}

// pathReportingWhisper echoes the path of the audio it was handed, so the
// handler's own response says where the recording was actually written.
func pathReportingWhisper(t *testing.T, dir string) string {
	t.Helper()
	return standInWhisper(t, dir, "echo-path",
		"@echo off\r\necho %~6\r\n",
		"#!/bin/sh\nprintf '%s\\n' \"$6\"\n")
}

// failingWhisper is a stand-in engine that exists, runs, and exits non-zero --
// the "the engine is there and the transcription failed" case, as distinct
// from "there is no engine", which is now refused before the request is read.
func failingWhisper(t *testing.T, dir string) string {
	t.Helper()
	return standInWhisper(t, dir, "failing-whisper",
		"@echo off\r\nexit /b 3\r\n",
		"#!/bin/sh\nexit 3\n")
}

// whisperModel writes a stand-in ggml model file and returns its directory.
//
// P3-479. ResolveWhisper now requires the model file to EXIST before it will
// report voice as available, because "switched on" and "able to run" are
// different facts and a microphone that appears for a missing model is a
// control that fails on every click. These tests configured a ModelDir with no
// model in it -- a configuration no user can have -- so they now write one.
func whisperModel(t *testing.T, dir, model string) string {
	t.Helper()
	path := filepath.Join(dir, "ggml-"+model+".bin")
	if err := os.WriteFile(path, []byte("stand-in ggml weights"), 0o600); err != nil {
		t.Fatalf("writing the stand-in model: %v", err)
	}
	return dir
}

// filesUnder returns every regular file under root, relative to it.
func filesUnder(t *testing.T, root string) []string {
	t.Helper()
	var found []string
	_ = filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil // a directory that vanished under us is not a finding
		}
		if d.IsDir() {
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			rel = path
		}
		found = append(found, filepath.ToSlash(rel))
		return nil
	})
	return found
}

// audioArtefactsInSystemTemp lists top-level entries in the system temp
// directory that only handleTranscribeAudio creates.
//
// Matched by prefix rather than counting everything, because the temp directory
// is shared with the rest of the machine and with this package's parallel tests;
// a raw count would be a flake generator. "rigrun-audio" is the name the old
// os.CreateTemp("", ...) used, and it is exactly what must stop appearing.
func audioArtefactsInSystemTemp(t *testing.T) []string {
	t.Helper()
	entries, err := os.ReadDir(os.TempDir())
	if err != nil {
		t.Fatalf("reading %s: %v", os.TempDir(), err)
	}
	var found []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "rigrun-audio") {
			found = append(found, e.Name())
		}
	}
	return found
}

func postAudio(t *testing.T, s *Server, classification string) *httptest.ResponseRecorder {
	t.Helper()
	body, contentType := createAudioMultipart(t, "meeting.wav", []byte("RIFF....fake pcm...."))
	req := httptest.NewRequest("POST", "/v1/audio/transcribe", body)
	req.Header.Set("Content-Type", contentType)
	if classification != "" {
		req.Header.Set("X-Classification", classification)
	}
	w := httptest.NewRecorder()
	s.handleTranscribeAudio(w, req)
	return w
}

// TestTranscribeAudioLeavesNothingBehind is the load-bearing half of P0-82.
func TestTranscribeAudioLeavesNothingBehind(t *testing.T) {
	dataDir := t.TempDir()
	binDir := t.TempDir()
	t.Setenv(envutil.DataDirEnvVar, dataDir)

	s := newTestServerWithWhisper(t, &WhisperConfig{
		Enabled:    true,
		BinaryPath: transcribingWhisper(t, binDir),
		ModelDir:   whisperModel(t, binDir, "base.en"),
		Model:      "base.en",
	})

	before := filesUnder(t, dataDir)

	// The system temp directory is watched TOO, and that is not belt-and-braces.
	// At HEAD the artefacts were written to %TEMP%, so a check that looked only
	// inside the data directory would find it spotless and pass while the
	// transcript sat in the system temp directory exactly as before -- an
	// assertion that agrees with the defect. Only entries this handler could
	// have produced are counted, because the package's other tests run in
	// parallel and the temp directory belongs to the whole machine.
	sysBefore := audioArtefactsInSystemTemp(t)

	w := postAudio(t, s, "")
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 from the stand-in transcriber, got %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "transcript-of-the-recording") {
		t.Fatalf("the handler did not return the stand-in transcript, so the local path was not exercised: %s", w.Body.String())
	}

	if sysAfter := audioArtefactsInSystemTemp(t); len(sysAfter) != len(sysBefore) {
		t.Errorf("the transcription left %d artefact(s) in the system temp directory %s:\n  %s\n\n(before the request: %v)\n\nThe recording and its transcript belong under the data directory, which %s governs and which is owner-only; %%TEMP%% is neither. See P0-82.",
			len(sysAfter)-len(sysBefore), os.TempDir(), strings.Join(sysAfter, "\n  "), sysBefore, envutil.DataDirEnvVar)
	}

	after := filesUnder(t, dataDir)
	if len(after) != len(before) {
		t.Errorf("the transcription left %d file(s) behind under the data directory %s:\n  %s\n\n(before the request: %v)\n\nThe transcript is the CUI-bearing artefact and it accumulated one per request forever, because --output-txt writes it BESIDE the audio and the cleanup named only the audio. The unit of cleanup has to be the working directory. See P0-82.",
			len(after)-len(before), dataDir, strings.Join(after, "\n  "), before)
	}
	for _, name := range after {
		if strings.HasSuffix(name, ".txt") {
			t.Errorf("a transcript survived at %s", filepath.Join(dataDir, name))
		}
	}
}

// TestTranscribeAudioStaysInsideTheDataDirectory is the containment half.
//
// A recording written to %TEMP% is not governed by RIGRUN_DATA_DIR and, on a
// shared machine, is not owner-only either.
func TestTranscribeAudioStaysInsideTheDataDirectory(t *testing.T) {
	dataDir := t.TempDir()
	binDir := t.TempDir()
	t.Setenv(envutil.DataDirEnvVar, dataDir)

	s := newTestServerWithWhisper(t, &WhisperConfig{
		Enabled:    true,
		BinaryPath: pathReportingWhisper(t, binDir),
		ModelDir:   whisperModel(t, binDir, "base.en"),
		Model:      "base.en",
	})

	w := postAudio(t, s, "")
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	var reported TranscriptionResponse
	if err := json.Unmarshal(w.Body.Bytes(), &reported); err != nil {
		t.Fatalf("decoding the response: %v (%s)", err, w.Body.String())
	}
	audioPath := strings.TrimSpace(reported.Text)
	if audioPath == "" {
		t.Fatalf("the stand-in reported no path: %s", w.Body.String())
	}
	if !envutil.PathIsUnder(audioPath, dataDir) {
		t.Errorf("the uploaded audio was written to %s, which is outside the data directory %s -- so %s does not contain the recording, and on a shared box the system temp directory is not owner-only either",
			audioPath, dataDir, envutil.DataDirEnvVar)
	}
}

// TestTranscribeAudioBlocksClassifiedCloudEgress is the AC-4 half.
//
// Research blocks CUI, chat consults paranoid mode, image generation blocks
// SECRET and above. Audio had NO gate at all, so with the OpenAI option turned
// on a recording of a classified conversation would have been uploaded with no
// marking check. Nothing here reaches the network: the assertion is that the
// request is refused BEFORE the upload is built.
func TestTranscribeAudioBlocksClassifiedCloudEgress(t *testing.T) {
	for _, marking := range []string{"CUI", "SECRET", "TOP SECRET"} {
		t.Run(marking, func(t *testing.T) {
			t.Setenv(envutil.DataDirEnvVar, t.TempDir())

			s := newTestServerWithWhisper(t, &WhisperConfig{
				Enabled:      true,
				UseOpenAI:    true,
				OpenAIAPIKey: "sk-test-never-used",
			})

			w := postAudio(t, s, marking)
			if w.Code != http.StatusForbidden {
				t.Fatalf("%s audio was accepted for CLOUD transcription with status %d; it must be refused before the recording is uploaded (NIST AC-4): %s", marking, w.Code, w.Body.String())
			}
		})
	}
}

// TestTranscribeAudioBlocksCloudEgressInParanoidMode is the SC-7 half.
func TestTranscribeAudioBlocksCloudEgressInParanoidMode(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	s := newTestServerWithWhisper(t, &WhisperConfig{
		Enabled: true, UseOpenAI: true, OpenAIAPIKey: "sk-test-never-used",
	})
	s.paranoidMode.Store(true)

	w := postAudio(t, s, "")
	if w.Code != http.StatusForbidden {
		t.Fatalf("cloud transcription was allowed in offline/paranoid mode with status %d; the recording would have left the machine (NIST SC-7): %s", w.Code, w.Body.String())
	}
}

// TestTranscribeAudioAllowsClassifiedLocalTranscription is the negative control
// that keeps the gate above honest.
//
// The gate must apply to the CLOUD path only. Local whisper.cpp is on-box
// inference; refusing classified audio there would block the safe option and
// leave the unsafe one, and a test that only proved "CUI is refused" would pass
// just as happily against that mistake.
func TestTranscribeAudioAllowsClassifiedLocalTranscription(t *testing.T) {
	dataDir := t.TempDir()
	binDir := t.TempDir()
	t.Setenv(envutil.DataDirEnvVar, dataDir)

	s := newTestServerWithWhisper(t, &WhisperConfig{
		Enabled: true, BinaryPath: transcribingWhisper(t, binDir), ModelDir: whisperModel(t, binDir, "base.en"), Model: "base.en",
	})
	s.paranoidMode.Store(true)

	w := postAudio(t, s, "SECRET")
	if w.Code != http.StatusOK {
		t.Fatalf("on-box transcription of SECRET audio was refused with status %d; nothing leaves the machine on this path, and gating it leaves the cloud path as the only option: %s", w.Code, w.Body.String())
	}
	if left := filesUnder(t, dataDir); len(left) != 0 {
		t.Errorf("classified audio left %d artefact(s) behind: %v", len(left), left)
	}
}
