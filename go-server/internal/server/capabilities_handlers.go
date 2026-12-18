// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// MODEL CAPABILITIES

// ModelCapabilities describes the capabilities of a model.
//
// FINISH.md P0-2682. Vision is a POINTER because the table behind it has three
// answers and this struct had two.
//
// llm.VisionSupport returns (supported, known) precisely so that "this model
// is text-only" and "nobody has catalogued this model" stay distinguishable --
// its own header says folding unknown into either answer "is precisely how
// table 1 came to refuse every image on the local tier". This handler called
// llm.IsVisionCapableModel, which discards `known`, so an uncatalogued model
// was published as a confident `vision:false`.
//
// That is not a cosmetic loss. VisionModelPicker EXCLUDES every candidate the
// server calls false, and it already types its answer `boolean | null` and
// reports the nulls as "could not check" -- the renderer was built for the
// third state and the server never sent one. Measured on this machine:
// gemma4:12b is installed, is uncatalogued by llm.visionModelPrefixes, and
// really does read images (it returned a freshly minted 5-digit nonce out of a
// PNG through this server's own /v1/chat/completions). The endpoint reported
// vision:false for it, so the one picker whose whole job is to offer a model
// that CAN see would have hidden the only installed model that reliably does.
// mistral-small3.1 is the same story with a paper trail: P0-300 deliberately
// narrowed the text-only entry to make it UNKNOWN *because it is multimodal*,
// and this endpoint answered false for it anyway.
//
// `null` rather than an extra boolean: the sole consumer already maps
// non-boolean to its third state, so this is a drop-in, and a reader that only
// understands two states still cannot mistake null for false the way it would
// mistake a missing `vision_known` for "known".
//
// FINISH.md P3-2688 / P3-2689 -- AND NOW THINKING AND TOOLS, WHICH THE NOTE
// ABOVE DEFERRED. The deferral said those two are "two-state predicates with
// no `known` to lose"; that was true of the FUNCTIONS and false of the TABLES
// behind them, which is why doing it properly meant giving each table a
// reader that keeps the answer the old one threw away:
//
//	llm.ThinkingSupport   -- thinkingModelPrefixes is a list of positives with
//	                         one determinate negative in front of it (an
//	                         embedding-only model really cannot think), so
//	                         "known" has two sources and a miss is a gap.
//	tools.ToolSupport     -- toolSupportedModels answered a MISS with a
//	                         zero-value entry carrying ToolSupportNone, so
//	                         "not catalogued" and "cannot call tools" were the
//	                         same value all the way out to the wire.
//
// The gating callers are deliberately unchanged. llm.IsThinkingCapableModel
// still decides whether to send Ollama `think: true`, and tools.SupportsTools
// still decides whether to offer a tool schema; for a GATE, unknown and no are
// correctly the same answer, because guessing an uncatalogued model into
// `think` gets it rejected. What was wrong was never the gate -- it was
// PUBLISHING a gate's answer as a capability claim. `never-heard-of-it`
// answered `thinking:false, tools:false` with exactly the confidence of a
// model somebody had checked.
//
// All three fields are now `*bool` and `null` means the same thing in each.
// A consumer that already maps non-boolean to a third state (VisionModelPicker
// types its answer `boolean | null`) needs no change; one that does not still
// cannot mistake null for false the way it would mistake an absent
// `thinking_known` for "known".
type ModelCapabilities struct {
	// Vision is nil when this build has no entry for the model. It is NOT a
	// synonym for false, which is a claim that the model cannot read images.
	Vision *bool `json:"vision"`
	// Thinking is nil when this build has no entry for the model. False is a
	// claim that the model cannot be driven with Ollama's `think: true`.
	Thinking *bool `json:"thinking"`
	// Tools is nil when this build has no entry for the model. False is a
	// claim that the model cannot call tools.
	Tools *bool `json:"tools"`
}

// handleModelCapabilities handles GET /v1/models/{name}/capabilities.
// Returns the capabilities (vision, thinking, tools) for the requested model.
func (s *Server) handleModelCapabilities(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if name == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("name", "model name is required"))
		return
	}

	var caps ModelCapabilities
	if supported, known := llm.VisionSupport(name); known {
		caps.Vision = &supported
	}
	if supported, known := llm.ThinkingSupport(name); known {
		caps.Thinking = &supported
	}
	if supported, known := tools.ToolSupport(name); known {
		caps.Tools = &supported
	}

	// FINISH.md P1-2687. ASK THE MACHINE THAT HAS THE MODEL, FOR THE TAIL THE
	// TABLES HAVE NEVER HEARD OF.
	//
	// Every answer above comes from a list somebody typed, so a model this
	// build predates is `null` on all three -- which is how gemma4:12b came to
	// be hidden by the picker (P0-2682) while the engine serving it was
	// answering `[completion vision audio tools thinking]` to an endpoint this
	// product ALREADY CALLS. llm.Client.GetModel has posted /api/show since
	// forever and decoded into a struct with no `capabilities` field.
	//
	// ORDER IS THE WHOLE DESIGN, and it is not a preference for local data:
	//
	//   table says known -> the table wins, always
	//   table says unknown -> the engine is asked
	//   engine has no list -> still unknown, and `null` is still the answer
	//
	// /api/show reports the model CARD's claim rather than behaviour, and it
	// claims `vision` for gemma4:e4b, which is blind (P0-2765 / P1-2683).
	// textOnlyModelPrefixes carries a measured entry for exactly that model,
	// so asking the engine first would overturn a measurement with a claim.
	// This is a better derivation for the uncatalogued tail and nothing more.
	//
	// The backend is asked at most ONCE per request, and only when at least
	// one of the three is still unknown, so a fully-catalogued model costs no
	// network call. A backend that errors or is absent leaves the answers
	// exactly as the tables left them.
	if s.backend != nil && (caps.Vision == nil || caps.Thinking == nil || caps.Tools == nil) {
		if show, err := s.backend.GetModel(r.Context(), name); err == nil && show != nil {
			if caps.Vision == nil {
				if supported, known := llm.EngineCapability(show.Capabilities, llm.CapabilityVision); known {
					caps.Vision = &supported
				}
			}
			if caps.Thinking == nil {
				if supported, known := llm.EngineCapability(show.Capabilities, llm.CapabilityThinking); known {
					caps.Thinking = &supported
				}
			}
			if caps.Tools == nil {
				if supported, known := llm.EngineCapability(show.Capabilities, llm.CapabilityTools); known {
					caps.Tools = &supported
				}
			}
		}
	}

	s.writeJSON(w, http.StatusOK, caps)
}
