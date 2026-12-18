// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// WHISPER ENGINE RESOLUTION
//
// FINISH.md P3-73 / P3-479. `WhisperConfig.Enabled` is a REQUEST to turn voice
// on. This file is what decides whether the request can be honoured, and it
// exists because "enabled" and "works" are different facts and collapsing them
// is how a product ships a microphone button that fails on every click.
//
// The rule this repo keeps coming back to: a capability that is not configured
// SAYS SO. It does not render a control that fails silently. So the server
// advertises `whisper.status: "enabled"` only when it has located a binary it
// can execute and a model file it can read -- and when the operator asked for
// voice and one of those is missing, it advertises "disabled" WITH A REASON
// rather than pretending nobody asked.

// WhisperResolution is the resolved truth about whether this process can
// transcribe, as opposed to whether somebody asked it to.
type WhisperResolution struct {
	// Ready is true only when a transcription request would actually reach an
	// engine. This is the value /health reports as "enabled".
	Ready bool

	// Requested is true when configuration asked for voice at all. Ready
	// without Requested is impossible; Requested without Ready is the
	// interesting case, and Reason explains it.
	Requested bool

	// Reason is why Ready is false while Requested is true. It is written for
	// a user to read, and it never instructs anyone to open a terminal or
	// visit a website (P0-194).
	Reason string

	// Mode is "local" or "openai".
	Mode string

	// Model is the model basename being used, e.g. "base.en".
	Model string

	// BinaryPath and ModelPath are the resolved absolute paths the local
	// engine will be invoked with. Empty in openai mode.
	BinaryPath string
	ModelPath  string
}

// whisperBinaryNames are the executable names whisper.cpp has shipped under.
// "whisper-cli" is the current name; "main" is what the build produced for
// years and is still what most local checkouts have.
//
// "main" is deliberately NOT searched for on PATH -- only inside RigRun's own
// engine directory. A bare "main" on somebody's PATH is not evidence that they
// have whisper.cpp, and executing a stranger's "main" because it shares a name
// with a build artefact is not a detection, it is an accident waiting to be a
// CVE.
var whisperBinaryNames = []string{"whisper-cli", "whisper"}

var whisperOwnDirBinaryNames = []string{"whisper-cli", "whisper", "main"}

func exeName(base string) string {
	if runtime.GOOS == "windows" {
		return base + ".exe"
	}
	return base
}

// WhisperEngineDir is where RigRun keeps a transcription engine it manages
// itself: <dataDir>/whisper, with models in <dataDir>/whisper/models.
//
// It is under the data directory on purpose. P0-82 established that everything
// on the audio path has to live somewhere RIGRUN_DATA_DIR governs; the engine
// and its model are not CUI, but keeping them beside the scratch directory is
// what makes "where does voice live" a question with one answer.
func WhisperEngineDir() (string, error) {
	return envutil.DataPath("whisper")
}

// WhisperModelDir is <dataDir>/whisper/models.
func WhisperModelDir() (string, error) {
	return envutil.DataPath("whisper", "models")
}

// whisperModelFileName maps a model basename to whisper.cpp's file naming.
// "base.en" -> "ggml-base.en.bin". A name that already looks like a filename
// is passed through, so an operator who put the literal file name in the
// config gets what they asked for rather than "ggml-ggml-base.en.bin.bin".
func whisperModelFileName(model string) string {
	if strings.HasSuffix(model, ".bin") {
		return model
	}
	return "ggml-" + model + ".bin"
}

// isExecutableFile reports whether path is a regular file we could exec.
//
// On Windows the executable bit does not exist, so the test is "is a file".
// Everywhere else an unset +x is a real and confusing failure mode -- the file
// is right there and the exec fails -- so it is checked and named.
func isExecutableFile(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return fmt.Errorf("%s is a directory, not a program", path)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
		return fmt.Errorf("%s is not marked executable", path)
	}
	return nil
}

// FoundWhisperEngine is what DetectWhisperEngine found on this machine. It is
// what Settings > Capabilities > Voice input shows instead of asking the user
// to type a path.
type FoundWhisperEngine struct {
	// BinaryPath is an executable that looks like whisper.cpp, or "".
	BinaryPath string `json:"binary_path,omitempty"`
	// BinarySource is where it was found: "configured", "rigrun", or "path".
	BinarySource string `json:"binary_source,omitempty"`
	// Models are the model basenames found, e.g. ["base.en", "small.en"].
	Models []string `json:"models"`
	// ModelDir is the directory those models were found in, or "".
	ModelDir string `json:"model_dir,omitempty"`
}

// DetectWhisperEngine looks for a usable local engine without being told where
// one is.
//
// This is the half of P0-194 that can be honoured without downloading
// anything: a user who already has whisper.cpp should never be asked to find
// it and type its path in, and a user who does not should be told what is
// missing in a sentence rather than handed a shell command.
func DetectWhisperEngine(configured *WhisperConfig) FoundWhisperEngine {
	found := FoundWhisperEngine{Models: []string{}}

	// 1. What configuration already names, if it is really there.
	if configured != nil && configured.BinaryPath != "" {
		if err := isExecutableFile(configured.BinaryPath); err == nil {
			found.BinaryPath = configured.BinaryPath
			found.BinarySource = "configured"
		}
	}

	// 2. RigRun's own engine directory.
	if found.BinaryPath == "" {
		if dir, err := WhisperEngineDir(); err == nil {
			for _, name := range whisperOwnDirBinaryNames {
				candidate := filepath.Join(dir, exeName(name))
				if err := isExecutableFile(candidate); err == nil {
					found.BinaryPath = candidate
					found.BinarySource = "rigrun"
					break
				}
			}
		}
	}

	// 3. PATH. An engine the user installed themselves is theirs to use; this
	// is the "pointing RigRun at something you already run is configuration,
	// not homework" case, done without making them point.
	if found.BinaryPath == "" {
		for _, name := range whisperBinaryNames {
			if p, err := exec.LookPath(name); err == nil {
				found.BinaryPath = p
				found.BinarySource = "path"
				break
			}
		}
	}

	// Models: the configured directory first, then RigRun's own.
	var modelDirs []string
	if configured != nil && configured.ModelDir != "" {
		modelDirs = append(modelDirs, configured.ModelDir)
	}
	if dir, err := WhisperModelDir(); err == nil {
		modelDirs = append(modelDirs, dir)
	}
	for _, dir := range modelDirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		var models []string
		for _, e := range entries {
			name := e.Name()
			if e.IsDir() || !strings.HasSuffix(name, ".bin") {
				continue
			}
			models = append(models, strings.TrimSuffix(strings.TrimPrefix(name, "ggml-"), ".bin"))
		}
		if len(models) > 0 {
			sort.Strings(models)
			found.Models = models
			found.ModelDir = dir
			break
		}
	}

	return found
}

// ResolveWhisper turns a WhisperConfig into the truth about what this process
// can do, and a sentence saying why when the answer is "nothing".
//
// It is called at startup and again on every configuration change, not per
// request: the point is that /health and the transcribe handler agree, and
// they only agree if they are reading one resolution.
//
// FINISH.md P3-1040 -- EVERY REASON BELOW OPENS WITH WHAT VOICE NEEDS, NEVER
// WITH WHETHER THE SWITCH IS ON.
//
// It used to open "Voice input is on, but ...". That reads correctly for the
// caller that resolves the LIVE config -- and it is false for the other
// caller. handleGetVoiceConfig computes CanEnableReason by resolving a
// HYPOTHETICAL WhisperConfig{Enabled: true}, on purpose, so that "is voice
// possible" has one answer rather than two; the desktop then renders that
// string under the voice switch. With the switch off, the 2026-09-15
// dumb-user audit measured a grey OFF switch 25 px above the words "Voice
// input is on, but there is no speech-to-text engine on this machine yet."
// Two contradictory statements of one fact, in one box.
//
// The rewrite is the whole fix and it is one word wide: a sentence that names
// the REQUIREMENT is true in both framings -- as the reason voice is not
// running, and as the reason it cannot yet be turned on -- so the single
// resolution can keep serving both callers, which is the property the
// hypothetical-probe design exists to preserve. Suppressing the sentence in
// the renderer instead would have left can_enable_reason with no reader.
//
// The remedy half of each sentence is untouched, and so is the rule it obeys:
// TestTheRefusalNeverHandsOutHomework runs every reason produced here past a
// ban list, so these strings still name the missing piece and stop.
func ResolveWhisper(cfg *WhisperConfig) WhisperResolution {
	if cfg == nil || !cfg.Enabled {
		// Nobody asked. This is the determinate "no" the desktop reads as an
		// absent `whisper` key and renders as no microphone at all.
		return WhisperResolution{}
	}

	res := WhisperResolution{
		Requested: true,
		Mode:      config.WhisperEngineLocal,
		Model:     cfg.Model,
	}
	if res.Model == "" {
		res.Model = config.DefaultWhisperModel
	}

	if cfg.UseOpenAI {
		res.Mode = config.WhisperEngineOpenAI
		if strings.TrimSpace(cfg.OpenAIAPIKey) == "" {
			res.Reason = "Cloud transcription is selected but no OpenAI key is set. " +
				"Settings > Capabilities > Voice input shows what RigRun found on this PC."
			return res
		}
		res.Ready = true
		return res
	}

	// Local engine.
	detected := DetectWhisperEngine(cfg)

	binary := cfg.BinaryPath
	if binary == "" {
		binary = detected.BinaryPath
	}
	if binary == "" {
		res.Reason = "Voice input needs a speech-to-text engine, and there is none on this machine yet. " +
			"Settings > Capabilities > Voice input shows what RigRun found on this PC."
		return res
	}
	if err := isExecutableFile(binary); err != nil {
		// The PATH, not the syscall. Driving this live produced
		// "cannot be run (CreateFile C:\...: The system cannot find the file
		// specified.)" -- a raw Win32 error inside a sentence a user reads in
		// Settings. This product already files rows against third-party error
		// text reaching the user (P0-353's Docker stderr, P0-243's raw API
		// JSON in a toast); it is not going to add one. The operator-facing
		// detail is in the VOICE log line, which carries the wrapped error.
		res.Reason = fmt.Sprintf("Voice input needs the speech-to-text engine that was at %s, and it is no longer there. "+
			"Settings > Capabilities > Voice input shows what RigRun found on this PC.", binary)
		log.Printf("VOICE | engine unusable at %s: %v", binary, err)
		return res
	}
	res.BinaryPath = binary

	modelDir := cfg.ModelDir
	if modelDir == "" {
		modelDir = detected.ModelDir
	}
	if modelDir == "" {
		res.Reason = fmt.Sprintf("Voice input found the engine at %s, but there is no speech model to run it against. "+
			"Settings > Capabilities > Voice input lists the speech models RigRun can see.", binary)
		return res
	}
	modelPath := filepath.Join(modelDir, whisperModelFileName(res.Model))
	if _, err := os.Stat(modelPath); err != nil {
		res.Reason = fmt.Sprintf("Voice input needs the %s speech model, and it is not at %s. "+
			"Settings > Capabilities > Voice input lists the speech models RigRun can see.", res.Model, modelPath)
		return res
	}
	res.ModelPath = modelPath

	res.Ready = true
	return res
}

// SETTING IT, AT RUNTIME, FROM THE APP

// SetWhisperConfig applies a voice configuration to the running server and
// re-resolves it.
//
// It is the ONE place s.whisperConfig is written, and it always writes
// s.whisperResolution in the same critical section. That is the point: the
// pair must never drift, because /health reads the resolution and the
// transcribe handler reads both.
func (s *Server) SetWhisperConfig(cfg *WhisperConfig) WhisperResolution {
	s.mu.Lock()
	res := s.setWhisperConfigLocked(cfg)
	s.mu.Unlock()

	logWhisperResolution(res)
	return res
}

// setWhisperConfigLocked is SetWhisperConfig for a caller that ALREADY HOLDS
// s.mu. It does not log, because logging while holding the server's lock is
// how a slow writer becomes a stalled server.
//
// WHY THIS EXISTS, and it is the sharpest thing this row produced.
//
// SetWhisperConfig took s.mu itself, and NewServerWithConfig calls it while
// holding s.mu for the whole constructor. Go's sync.Mutex is not reentrant, so
// the constructor blocked on itself and NEVER RETURNED. The server sat at
// BOOT_PHASE | building-routes forever and the desktop showed "Starting the
// API" permanently. It was unconditional -- WhisperConfigFromFile always
// returns a non-nil pointer, so the branch fired for every user on every run,
// not only for anyone who had configured voice.
//
// Measured: a pre-whisper build reached chat in ~2,400 ms; the tree carrying
// the bug was still {"status":"starting","phase":"building-routes"} at
// 181,145 ms, at ~0.09 CPU -- a lock wait, not a spin.
//
// THE GAP THAT LET IT THROUGH IS WORTH MORE THAN THE FIX. `go build` passed.
// The whole unit suite passed, this package's included, because every test
// constructs a Server with NewServer(0) and then calls SetWhisperConfig -- the
// path with no lock held. NOTHING in the unit suite starts a real server
// through NewServerWithConfig, so a defect that bricks startup for every user
// was invisible to every gate except the boot-gate e2e in cmd/serve, which is
// slow and was not what anybody ran while iterating.
//
// The invariant is preserved and it is why this is a helper rather than a
// second assignment in server.go: s.whisperConfig and s.whisperResolution are
// still written in ONE place, in one critical section, so they cannot drift.
// /health reads the resolution and handleTranscribeAudio reads both.
//
//nolint:unused // called by NewServerWithConfig; see the comment above.
func (s *Server) setWhisperConfigLocked(cfg *WhisperConfig) WhisperResolution {
	res := ResolveWhisper(cfg)
	s.whisperConfig = cfg
	s.whisperResolution = res
	return res
}

// logWhisperResolution says what voice ended up being, outside any lock.
func logWhisperResolution(res WhisperResolution) {
	switch {
	case !res.Requested:
		log.Printf("VOICE | transcription off (no whisper configuration)")
	case res.Ready && res.Mode == config.WhisperEngineOpenAI:
		log.Printf("VOICE | transcription ENABLED | mode=openai model=%s", res.Model)
	case res.Ready:
		log.Printf("VOICE | transcription ENABLED | mode=local model=%s engine=%s", res.Model, res.BinaryPath)
	default:
		// Loud, and at the same level as a success. An operator who switched
		// voice on and got nothing must be able to find out why from the log
		// without turning on debug output.
		log.Printf("VOICE | transcription REQUESTED BUT UNAVAILABLE | %s", res.Reason)
	}
}

// WhisperState returns the live configuration and what it resolves to.
func (s *Server) WhisperState() (*WhisperConfig, WhisperResolution) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.whisperConfig, s.whisperResolution
}

// persistWhisperConfig writes the voice setting to ~/.rigrun/config.toml.
//
// Read-modify-write through config.Load/config.Save, which is exactly what
// persistParanoidMode does and exactly what `rigrun config set` does --
// deliberately, so the HTTP server, the desktop Settings page and the CLI
// cannot end up with three ideas of where this setting lives. P0-320.
//
// The runtime change is applied by the caller BEFORE this runs, so a
// persistence failure leaves the session behaving as the user asked and
// returns an error naming what will not survive a restart. Silently losing the
// setting at restart is the worse failure.
func persistWhisperConfig(w *WhisperConfig) error {
	cfg, err := config.Load()
	if err != nil || cfg == nil {
		return fmt.Errorf("voice input is set for this session but could not be saved "+
			"(config unreadable: %v); it will not survive a restart", err)
	}

	cfg.Whisper.Enabled = w != nil && w.Enabled
	if w != nil {
		cfg.Whisper.Engine = config.WhisperEngineLocal
		if w.UseOpenAI {
			cfg.Whisper.Engine = config.WhisperEngineOpenAI
		}
		cfg.Whisper.BinaryPath = w.BinaryPath
		cfg.Whisper.ModelDir = w.ModelDir
		cfg.Whisper.Model = w.Model
	}

	if err := config.Save(cfg); err != nil {
		return fmt.Errorf("voice input is set for this session but could not be saved "+
			"(%w); it will not survive a restart", err)
	}
	return nil
}

// WhisperConfigFromFile builds the server-side config from the file/env config.
//
// This function is the wire P3-73 was about. `cmd/serve` built a ServerConfig
// literal with 42 fields and WhisperConfig was not one of them, so the type
// existed, the handler existed, the health field existed, and nothing ever
// assigned any of it. Everything downstream of here was already built.
func WhisperConfigFromFile(fc config.WhisperConfig, openAIKey string) *WhisperConfig {
	return &WhisperConfig{
		Enabled:      fc.Enabled,
		BinaryPath:   fc.BinaryPath,
		ModelDir:     fc.ModelDir,
		Model:        fc.Model,
		UseOpenAI:    strings.EqualFold(fc.Engine, config.WhisperEngineOpenAI),
		OpenAIAPIKey: openAIKey,
	}
}
