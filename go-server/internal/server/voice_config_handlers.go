// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"log"
	"net/http"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// THE CONFIGURATION SURFACE FOR VOICE (P3-73 / P0-194)
//
// THE ARGUMENT, because this is the part of the row that is a judgement call
// rather than a wiring job.
//
// P3-73 closed as "voice cannot be enabled by any means". The cheapest way to
// reopen it is a `[whisper]` section in config.example.toml and nothing else.
// That would be wrong, and it would be wrong in exactly the way the row is
// about: a control nobody can discover is a control that exists on paper, and
// the ADR's disposition was already reached once on the strength of a switch
// that was not there. Shipping "copy config.example.toml to ~/.rigrun and add
// enabled = true" closes P3-73 by committing P0-194 -- the owner's rule is
// that RigRun does its own setup and never sends a user to another
// application, and a text editor is another application. The clearest refusal
// in the product (the CUI classification 403) is filed as a defect, P0-354,
// for ending in exactly that sentence.
//
// So the switch has a surface. These two endpoints are it:
//
//	GET  /v1/voice/config   what voice is set to, what that resolves to on
//	                        THIS machine, and what engines and models RigRun
//	                        can already see -- so Settings > Capabilities >
//	                        Voice input can offer a button rather than a text
//	                        field.
//	PUT  /v1/voice/config   set it. Applied to the running server immediately
//	                        (no restart) and written back to ~/.rigrun/
//	                        config.toml, the same read-modify-write the CLI
//	                        and SetParanoidMode use.
//
// The TOML section is the persistence format and an operator escape hatch, not
// the way in. That distinction is what makes it configuration instead of
// homework: the file is where the app writes, not where the user is sent.
//
// WHAT THIS DOES NOT DO, said plainly rather than left to be discovered: it
// does not download a speech-to-text engine. A user with no whisper.cpp
// anywhere on their machine still cannot turn voice on from here, and the
// honest response to that is the one below -- `can_enable: false` with a
// sentence naming what is missing -- not a link to a GitHub release page. The
// full P0-194 answer is `setup:install-whisper` alongside
// `setup:install-ollama`, with P0-301's confirmation, size, progress and
// cancel. That is filed, not pretended.

// VoiceConfigResponse is what GET /v1/voice/config returns.
type VoiceConfigResponse struct {
	// Enabled is what the user asked for.
	Enabled bool `json:"enabled"`
	// Engine is "local" or "openai".
	Engine string `json:"engine"`
	// Model is the model basename, e.g. "base.en".
	Model string `json:"model"`
	// BinaryPath and ModelDir are what configuration names, which may be
	// empty when RigRun is finding them itself.
	BinaryPath string `json:"binary_path"`
	ModelDir   string `json:"model_dir"`

	// Ready is whether a transcription would actually work right now.
	Ready bool `json:"ready"`
	// Reason is why it would not. Present whenever Enabled is true and Ready
	// is false, and written for a user to read.
	Reason string `json:"reason,omitempty"`

	// CanEnable is whether turning voice on from here would produce a working
	// microphone. False means the machine has no engine to run.
	CanEnable bool `json:"can_enable"`
	// CanEnableReason says what is missing when CanEnable is false. It names
	// the missing thing; it does not hand out a shell command or a URL.
	CanEnableReason string `json:"can_enable_reason,omitempty"`

	// Detected is what RigRun found without being told.
	Detected FoundWhisperEngine `json:"detected"`
}

// VoiceConfigRequest is the PUT body. Every field is optional; an omitted
// field keeps its current value, so the toggle does not have to resend paths
// it never showed the user.
type VoiceConfigRequest struct {
	Enabled    *bool   `json:"enabled,omitempty"`
	Engine     *string `json:"engine,omitempty"`
	Model      *string `json:"model,omitempty"`
	BinaryPath *string `json:"binary_path,omitempty"`
	ModelDir   *string `json:"model_dir,omitempty"`
}

// handleGetVoiceConfig handles GET /v1/voice/config.
func (s *Server) handleGetVoiceConfig(w http.ResponseWriter, r *http.Request) {
	cfg, res := s.WhisperState()
	s.writeJSON(w, http.StatusOK, s.voiceConfigResponse(cfg, res))
}

// voiceConfigResponse assembles the answer from the live state plus a fresh
// detection sweep. Detection is deliberately NOT cached: an engine the user
// has just put in place must show up without restarting the backend, which is
// the whole reason this endpoint exists rather than a startup log line.
func (s *Server) voiceConfigResponse(cfg *WhisperConfig, res WhisperResolution) VoiceConfigResponse {
	out := VoiceConfigResponse{
		Engine:   config.WhisperEngineLocal,
		Model:    config.DefaultWhisperModel,
		Ready:    res.Ready,
		Reason:   res.Reason,
		Detected: DetectWhisperEngine(cfg),
	}
	if cfg != nil {
		out.Enabled = cfg.Enabled
		out.BinaryPath = cfg.BinaryPath
		out.ModelDir = cfg.ModelDir
		if cfg.Model != "" {
			out.Model = cfg.Model
		}
		if cfg.UseOpenAI {
			out.Engine = config.WhisperEngineOpenAI
		}
	}

	// Would turning it on work? Answer it by RESOLVING a hypothetical
	// enabled-config rather than by re-deriving the rules here. Two copies of
	// "is voice possible" is how the answer starts depending on which one you
	// asked.
	probe := &WhisperConfig{Enabled: true, Model: out.Model}
	if cfg != nil {
		probe.BinaryPath = cfg.BinaryPath
		probe.ModelDir = cfg.ModelDir
		probe.UseOpenAI = cfg.UseOpenAI
		probe.OpenAIAPIKey = cfg.OpenAIAPIKey
	}
	probeRes := ResolveWhisper(probe)
	out.CanEnable = probeRes.Ready
	if !probeRes.Ready {
		out.CanEnableReason = probeRes.Reason
	}

	return out
}

// handlePutVoiceConfig handles PUT /v1/voice/config.
func (s *Server) handlePutVoiceConfig(w http.ResponseWriter, r *http.Request) {
	userID := getUserID(r)

	var body VoiceConfigRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	current, _ := s.WhisperState()
	next := &WhisperConfig{Model: config.DefaultWhisperModel}
	if current != nil {
		copied := *current
		next = &copied
	}
	if next.Model == "" {
		next.Model = config.DefaultWhisperModel
	}

	if body.Engine != nil {
		engine := strings.ToLower(strings.TrimSpace(*body.Engine))
		switch engine {
		case config.WhisperEngineLocal:
			next.UseOpenAI = false
		case config.WhisperEngineOpenAI:
			next.UseOpenAI = true
		default:
			s.writeProblem(w, ProblemValidationInvalidParameter("engine",
				"engine must be \"local\" (on-device) or \"openai\" (cloud)"))
			return
		}
	}
	if body.Model != nil {
		next.Model = strings.TrimSpace(*body.Model)
	}
	if body.BinaryPath != nil {
		next.BinaryPath = strings.TrimSpace(*body.BinaryPath)
	}
	if body.ModelDir != nil {
		next.ModelDir = strings.TrimSpace(*body.ModelDir)
	}
	if body.Enabled != nil {
		next.Enabled = *body.Enabled
	}

	// REFUSE TO TURN ON SOMETHING THAT CANNOT WORK.
	//
	// The alternative -- accept it, store it, and let /health report
	// "disabled" with a reason -- leaves a user looking at a toggle they just
	// switched on and a composer with no microphone in it. The toggle would be
	// lying about its own state. A setting that cannot take effect is refused
	// at the moment it is made, with the reason, which is the only moment the
	// user is looking.
	if next.Enabled {
		if probe := ResolveWhisper(next); !probe.Ready {
			log.Printf("VOICE_CONFIG_REFUSED | user=%s reason=%s", userID, probe.Reason)
			s.writeError(w, http.StatusConflict, httputil.Curated(probe.Reason))
			return
		}
	}

	res := s.SetWhisperConfig(next)
	log.Printf("VOICE_CONFIG | user=%s enabled=%t mode=%s model=%s ready=%t",
		userID, next.Enabled, res.Mode, next.Model, res.Ready)

	out := s.voiceConfigResponse(next, res)
	if err := persistWhisperConfig(next); err != nil {
		// Applied, not saved. Say which -- the session behaves as asked and
		// the user is told it will not survive a restart, rather than finding
		// out at the next launch.
		out.Reason = strings.TrimSpace(out.Reason + " " + err.Error())
		log.Printf("VOICE_CONFIG | user=%s persist_error=%v", userID, err)
	}
	s.writeJSON(w, http.StatusOK, out)
}
