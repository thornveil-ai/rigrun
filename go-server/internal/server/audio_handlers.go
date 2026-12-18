// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// CONSTANTS & TYPES

// MaxAudioUploadSize is the maximum allowed size for audio uploads (25 MB).
const MaxAudioUploadSize = 25 << 20 // 25 MB

// WhisperConfig holds configuration for the Whisper transcription backend.
type WhisperConfig struct {
	Enabled      bool   `json:"enabled"`
	BinaryPath   string `json:"binary_path"`
	ModelDir     string `json:"model_dir"`
	Model        string `json:"model"` // e.g. "base.en"
	UseOpenAI    bool   `json:"use_openai"`
	OpenAIAPIKey string `json:"-"` // never serialize
}

// TranscriptionResponse is the JSON response for a successful transcription.
type TranscriptionResponse struct {
	Text         string  `json:"text"`
	Language     string  `json:"language"`
	DurationSecs float64 `json:"duration_secs"`
}

// openAITranscriptionResponse is the JSON shape returned by the OpenAI API.
type openAITranscriptionResponse struct {
	Text string `json:"text"`
}

// POST /v1/audio/transcribe

// handleTranscribeAudio handles POST /v1/audio/transcribe.
// Accepts multipart/form-data with field "audio" (required) and "language" (optional, default "en").
func (s *Server) handleTranscribeAudio(w http.ResponseWriter, r *http.Request) {
	userID := getUserID(r)

	// Check that whisper is configured, enabled, AND resolvable.
	//
	// P3-479. `Enabled` used to be the whole gate, and for the life of the
	// product nothing ever set it, so this was a 503 on every install. Now that
	// it CAN be set, "switched on" and "able to run" are different facts and
	// both are checked here -- from the same stored resolution /health reports,
	// so the endpoint cannot refuse a capability the health check is
	// advertising, or serve one it is denying.
	cfg, res := s.WhisperState()

	if cfg == nil || !cfg.Enabled {
		s.writeProblem(w, ProblemServerUnavailable("audio transcription not configured"))
		return
	}
	if !res.Ready {
		// The reason is the user's, not the log's. It names the missing piece
		// and points at Settings > Capabilities > Voice input, which is an
		// in-app destination -- never a terminal command or a website (P0-194).
		s.writeProblem(w, ProblemServerUnavailable(res.Reason))
		return
	}

	// Limit request body to 25 MB
	r.Body = http.MaxBytesReader(w, r.Body, MaxAudioUploadSize)

	// Parse multipart form
	if err := r.ParseMultipartForm(MaxAudioUploadSize); err != nil {
		// M-29: Use errors.As with *http.MaxBytesError instead of string comparison.
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			s.writeProblem(w, ProblemValidationBodyTooLarge(MaxAudioUploadSize))
			return
		}
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	// Extract "audio" form file
	file, handler, err := r.FormFile("audio")
	if err != nil {
		s.writeProblem(w, ProblemValidationInvalidParameter("audio", "audio file is required in multipart form field 'audio'"))
		return
	}
	defer file.Close()

	// Language hint (default "en")
	language := r.FormValue("language")
	if language == "" {
		language = "en"
	}

	// AC-4 / SC-7 EGRESS GATES (P0-82).
	//
	// This handler had neither, alone among the surfaces that can reach a
	// third party: research blocks CUI and above, chat consults paranoid mode,
	// image generation blocks SECRET and above. Audio had nothing -- so with
	// the OpenAI option turned on, a recording of a classified conversation
	// would have been uploaded to api.openai.com with no marking gate at all,
	// and the only reason it never happened is that P3-73 leaves the whole
	// handler unreachable.
	//
	// The gates apply to the OPENAI path specifically, because that is the one
	// that leaves the machine. Local whisper.cpp is on-box inference: refusing
	// it for classified audio would gate the safe option and leave the unsafe
	// one, which is the wrong way round. What classified audio needs from the
	// local path is containment, and that is the scratch directory below.
	//
	// Detection is header-only. There is no text to scan yet -- that is what
	// the request is asking for -- so X-Classification is the entire signal,
	// and detectClassification already fails safe to CUI on a malformed value.
	if cfg.UseOpenAI {
		classification := s.detectClassification(nil, r.Header.Get("X-Classification"))
		if allowed, reason := webSearchEgressAllowed(classification); !allowed {
			log.Printf("AUDIO_TRANSCRIBE_BLOCKED | user=%s reason=%s classification=%s", userID, reason, classification.String())
			s.writeError(w, http.StatusForbidden, httputil.Messagef(
				"Cloud transcription is unavailable for %s content: the recording would be uploaded to an external provider, and this content may not leave the machine (NIST AC-4). Configure the local Whisper backend instead.",
				classification.String()))
			return
		}
		if s.paranoidMode.Load() || offline.IsOfflineMode() {
			log.Printf("AUDIO_TRANSCRIBE_BLOCKED | user=%s reason=%s", userID, routingReasonParanoidMode)
			s.writeError(w, http.StatusForbidden,
				"Cloud transcription is unavailable in Air-gapped mode: the recording would be uploaded to an external provider (NIST SC-7). Configure the local Whisper backend instead.")
			return
		}
	}

	// A CONTAINED, OWNER-ONLY SCRATCH DIRECTORY -- not os.CreateTemp("", ...).
	//
	// P0-82, and it is two defects rather than one:
	//
	//   - os.CreateTemp("") resolves %TEMP%/$TMPDIR, which envutil.DataDir does
	//     not govern. A RIGRUN_DATA_DIR redirect did not contain the audio, and
	//     on a shared box the system temp directory is not owner-only.
	//   - transcribeLocal passes --output-txt, so whisper.cpp writes
	//     <audiofile>.txt BESIDE the audio. The old cleanup removed exactly
	//     tmpFile.Name(). The transcript -- the CUI-bearing artefact, the one
	//     that is readable without a decoder -- was the file that stayed, and
	//     it accumulated one per request forever.
	//
	// So the unit of cleanup is a DIRECTORY, removed with RemoveAll. Anything
	// the transcriber decides to write beside its input goes with it, including
	// artefacts from flags nobody has added yet. Cleaning up a list of expected
	// filenames is how the .txt survived in the first place.
	scratchRoot, err := envutil.DataPath("tmp", "audio")
	if err != nil {
		log.Printf("AUDIO_TRANSCRIBE | user=%s error=data_dir: %v", userID, err)
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}
	if err := security.SecureStateDir(scratchRoot); err != nil {
		log.Printf("AUDIO_TRANSCRIBE | user=%s error=scratch_dir: %v", userID, err)
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}
	workDir, err := os.MkdirTemp(scratchRoot, "req-*")
	if err != nil {
		log.Printf("AUDIO_TRANSCRIBE | user=%s error=create_temp: %v", userID, err)
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}
	defer func() {
		if err := os.RemoveAll(workDir); err != nil {
			// Loud, not DEBUG. A failure here means audio and a transcript of
			// it are still on disk, which is the exact condition this item is
			// about; it must not be discoverable only by turning on debug logs.
			log.Printf("AUDIO_TRANSCRIBE | user=%s error=scratch_cleanup dir=%s: %v", userID, workDir, err)
			_ = security.AuditLogEvent(userID, "AUDIO_SCRATCH_RETAINED", map[string]string{
				"dir":   workDir,
				"error": err.Error(),
			})
		}
	}()

	// filepath.Base on the client-supplied extension: the filename comes off
	// the wire and must not be able to steer the path out of workDir.
	tmpFile, err := os.CreateTemp(workDir, "audio-*"+filepath.Ext(filepath.Base(handler.Filename)))
	if err != nil {
		log.Printf("AUDIO_TRANSCRIBE | user=%s error=create_temp: %v", userID, err)
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	written, err := io.Copy(tmpFile, file)
	tmpFile.Close()
	if err != nil {
		log.Printf("AUDIO_TRANSCRIBE | user=%s error=write_temp: %v", userID, err)
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	// Dispatch to the appropriate backend
	var text string
	var durationSecs float64

	if cfg.UseOpenAI {
		text, durationSecs, err = s.transcribeOpenAI(r.Context(), tmpFile.Name(), language)
	} else {
		text, durationSecs, err = s.transcribeLocal(r.Context(), tmpFile.Name(), language, written)
	}

	if err != nil {
		log.Printf("AUDIO_TRANSCRIBE | user=%s error=transcribe: %v", userID, err)
		// A CONTAINER MISMATCH IS THE CALLER'S FACT, NOT AN INTERNAL ONE.
		// ProblemServerInternal redacts its detail on purpose, which is right
		// for a subprocess failure and wrong for "you sent a WebM file" -- the
		// second is something the sender can act on, and hiding it makes a
		// transcode regression indistinguishable from a broken engine.
		var container *UnsupportedAudioContainerError
		if errors.As(err, &container) {
			s.writeProblem(w, ProblemValidationInvalidParameter("audio", container.Detail))
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	log.Printf("AUDIO_TRANSCRIBE | user=%s language=%s duration=%.1fs len=%d", userID, language, durationSecs, len(text))

	s.writeJSON(w, http.StatusOK, TranscriptionResponse{
		Text:         text,
		Language:     language,
		DurationSecs: durationSecs,
	})
}

// LOCAL WHISPER.CPP BACKEND

// transcribeLocal runs the whisper.cpp binary to transcribe audio.
// M-30: Accepts parent context (from request) so client cancellation propagates.
func (s *Server) transcribeLocal(ctx context.Context, audioPath, language string, fileSize int64) (string, float64, error) {
	_, res := s.WhisperState()

	// THE CONTAINER CHECK (P3-76 blocker 3).
	//
	// whisper.cpp reads WAV. It does not demux a Matroska/WebM container and
	// it does not decode Opus -- the ffmpeg-backed input path is an optional
	// build flag, not something a downloaded release can be assumed to have.
	// The desktop client recorded `audio/webm;codecs=opus` and posted it
	// straight here, and nothing between the two transcoded anything, so the
	// day voice was wired the engine would have been handed a container it
	// cannot open and the user would have seen "Transcription failed" with no
	// way to learn why.
	//
	// The transcode now happens in the renderer, where Chromium already has an
	// Opus decoder (see voice-service.ts toWavPcm16Mono). This check is the
	// other half of that contract: it refuses a non-WAV upload BY NAME instead
	// of passing it to a binary that will fail with its own stderr. A defect
	// in the transcode must not look like a defect in the engine.
	if err := requireWavContainer(audioPath); err != nil {
		return "", 0, err
	}

	// Wrap with a timeout to prevent the whisper binary from hanging forever.
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	cmd := exec.CommandContext(ctx,
		res.BinaryPath,
		"-m", res.ModelPath,
		"-l", language,
		"-f", audioPath,
		"--no-timestamps",
		"--output-txt",
	)

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return "", 0, fmt.Errorf("whisper binary timed out after 5 minutes")
		}
		return "", 0, fmt.Errorf("whisper binary failed: %w (stderr: %s)", err, stderr.String())
	}

	text := strings.TrimSpace(stdout.String())

	// Duration, read from the file rather than guessed from its size.
	//
	// P3-76 again: the old line was `fileSize / (16000*2)`, a raw-PCM formula
	// applied to whatever arrived. Against compressed Opus that is roughly an
	// order of magnitude low, and it was reported to the client as a fact. A
	// WAV header carries the sample rate and the byte rate, so the answer is
	// available for the cost of reading 44 bytes; the size heuristic is kept
	// only for a file whose header will not parse, and it is then at least
	// being applied to the PCM it was written for.
	durationSecs, err := wavDurationSecs(audioPath)
	if err != nil {
		durationSecs = float64(fileSize) / (16000 * 2)
	}

	return text, durationSecs, nil
}

// WAV CONTAINER HELPERS

// wavHeaderSize is the smallest RIFF/WAVE header worth attempting to parse.
const wavHeaderSize = 44

// UnsupportedAudioContainerError is "you sent the wrong kind of file", which is
// a DIFFERENT fact from "the transcription failed" and has to be answered
// differently.
//
// Found by the falsification run for P3-76 blocker 3, which is the whole point
// of doing them: the refusal was correct, specific and named the container --
// and then went out through ProblemServerInternal, which redacts its detail to
// "An internal error occurred. Please try again later." So a transcode
// regression would have reached the user as a generic 500 with the useful
// sentence visible only in the server log. A refusal nobody can read is the
// same shape as no refusal at all.
type UnsupportedAudioContainerError struct {
	Detail string
}

func (e *UnsupportedAudioContainerError) Error() string { return e.Detail }

// requireWavContainer refuses anything that is not a RIFF container.
//
// It matches on the RIFF magic specifically because that is the distinction
// that matters: a WebM/Matroska file starts with the EBML magic 1A 45 DF A3,
// and an Ogg/Opus file with "OggS". Both are what MediaRecorder produces and
// neither is something whisper.cpp can open.
func requireWavContainer(audioPath string) error {
	f, err := os.Open(audioPath)
	if err != nil {
		return fmt.Errorf("open recording: %w", err)
	}
	defer f.Close()

	var magic [4]byte
	if _, err := io.ReadFull(f, magic[:]); err != nil {
		return &UnsupportedAudioContainerError{Detail: "The recording is empty or truncated, so there is nothing to transcribe."}
	}
	if string(magic[:]) == "RIFF" {
		return nil
	}

	switch {
	case magic == [4]byte{0x1A, 0x45, 0xDF, 0xA3}:
		return &UnsupportedAudioContainerError{Detail: "This recording is a WebM/Opus file and on-device transcription reads WAV audio. " +
			"The recording was not converted before it was sent."}
	case string(magic[:]) == "OggS":
		return &UnsupportedAudioContainerError{Detail: "This recording is an Ogg/Opus file and on-device transcription reads WAV audio. " +
			"The recording was not converted before it was sent."}
	default:
		return &UnsupportedAudioContainerError{Detail: "This recording is not WAV audio, and on-device transcription reads WAV audio."}
	}
}

// wavDurationSecs reads the duration out of a canonical RIFF/WAVE header.
func wavDurationSecs(audioPath string) (float64, error) {
	f, err := os.Open(audioPath)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	header := make([]byte, wavHeaderSize)
	if _, err := io.ReadFull(f, header); err != nil {
		return 0, fmt.Errorf("short WAV header: %w", err)
	}
	if string(header[0:4]) != "RIFF" || string(header[8:12]) != "WAVE" {
		return 0, fmt.Errorf("not a RIFF/WAVE header")
	}

	byteRate := binary.LittleEndian.Uint32(header[28:32])
	if byteRate == 0 {
		return 0, fmt.Errorf("WAV header declares a zero byte rate")
	}

	info, err := f.Stat()
	if err != nil {
		return 0, err
	}
	payload := info.Size() - int64(wavHeaderSize)
	if payload < 0 {
		payload = 0
	}
	return float64(payload) / float64(byteRate), nil
}

// OPENAI WHISPER API BACKEND

// transcribeOpenAI sends the audio file to the OpenAI Whisper API.
// M-30: Accepts parent context (from request) so client cancellation propagates.
func (s *Server) transcribeOpenAI(parentCtx context.Context, audioPath, language string) (string, float64, error) {
	s.mu.RLock()
	cfg := s.whisperConfig
	s.mu.RUnlock()

	// Open audio file
	f, err := os.Open(audioPath)
	if err != nil {
		return "", 0, fmt.Errorf("open audio file: %w", err)
	}
	defer f.Close()

	// Get file size for duration estimate
	fi, err := f.Stat()
	if err != nil {
		return "", 0, fmt.Errorf("stat audio file: %w", err)
	}

	// Build multipart form
	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)

	part, err := writer.CreateFormFile("file", filepath.Base(audioPath))
	if err != nil {
		return "", 0, fmt.Errorf("create form file: %w", err)
	}
	if _, err := io.Copy(part, f); err != nil {
		return "", 0, fmt.Errorf("copy audio data: %w", err)
	}

	if err := writer.WriteField("model", "whisper-1"); err != nil {
		return "", 0, fmt.Errorf("write model field: %w", err)
	}
	if err := writer.WriteField("language", language); err != nil {
		return "", 0, fmt.Errorf("write language field: %w", err)
	}
	if err := writer.Close(); err != nil {
		return "", 0, fmt.Errorf("close multipart writer: %w", err)
	}

	// Send request with a timeout to prevent indefinite hangs on external calls.
	ctx, cancel := context.WithTimeout(parentCtx, 120*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, "POST", "https://api.openai.com/v1/audio/transcriptions", body)
	if err != nil {
		return "", 0, fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+cfg.OpenAIAPIKey)
	req.Header.Set("Content-Type", writer.FormDataContentType())

	httpClient := &http.Client{Timeout: 120 * time.Second}
	resp, err := httpClient.Do(req)
	if err != nil {
		return "", 0, fmt.Errorf("openai request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		respBody, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if err != nil {
			return "", 0, fmt.Errorf("openai returned status %d (failed to read body: %v)", resp.StatusCode, err)
		}
		return "", 0, fmt.Errorf("openai returned status %d: %s", resp.StatusCode, string(respBody))
	}

	var result openAITranscriptionResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", 0, fmt.Errorf("decode openai response: %w", err)
	}

	// Estimate duration from file size (same heuristic)
	durationSecs := float64(fi.Size()) / (16000 * 2)

	return result.Text, durationSecs, nil
}
