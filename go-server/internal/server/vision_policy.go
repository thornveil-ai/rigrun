// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"log"
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// refuseImagesModelCannotSee writes a 400 and returns true when the request
// carries images and the SELECTED model is known not to accept them.
//
// FINISH.md P0-280. THE THREE IMAGE PATHS DISAGREED WITH EACH OTHER, AND
// NEITHER ANSWER DEPENDED ON THE MODEL:
//
//   - non-streaming refused EVERY image whenever no separate vision backend was
//     configured. It read the capability matrix for the LOCAL TIER -- a
//     literal tier constant -- whose SupportsVision was a hardcoded false, so
//     the SupportsVision read was a compile-time-constant false. gemma3:4b,
//     which this product's own download catalog describes as multimodal, was
//     refused. So was gemma4:e4b, which model.ModelCapabilities marked
//     vision-capable -- wrongly, as P0-2765 later measured, and that map has
//     since been deleted under P2-2685 for having no callers.
//   - streaming and agentic had NO gate at all and forwarded every image to
//     whatever was selected, including models that cannot read one.
//
// So the path the desktop uses always allowed and the path API clients use
// always refused, and the difference was which function someone had happened to
// add a check to.
//
// The decision is now the model's, taken in one place, on all three paths:
//
//	known & capable    -> allowed
//	known & text-only  -> 400 naming the model
//	UNKNOWN            -> allowed, and logged
//
// Unknown is allowed deliberately, and this is the judgement call in the row:
// refusing what we have not catalogued would break every user running a
// multimodal model our tables have never heard of, to protect them from a
// failure the backend reports anyway. Allowing it preserves exactly the
// behaviour the shipping (streaming) path already has. It is logged so that an
// unlisted model shows up as an absence of knowledge rather than as silence.
//
// A configured vision backend short-circuits the whole question WHEN THE
// REQUEST WILL ACTUALLY GO THERE: the images go to the vision model, not to
// the chat model. P0-300 corrected that from "whenever one is configured" —
// see visionRouteFor below.
func (s *Server) refuseImagesModelCannotSee(w http.ResponseWriter, images []ResolvedImage, model string) bool {
	if len(images) == 0 {
		return false
	}
	// FINISH.md P0-430. THE MODEL LOCK IS A SECOND RESOLUTION, AND THIS GATE
	// DID NOT PERFORM IT.
	//
	// P0-355 named server.go:3882's MODEL_UPGRADE as the re-decision the gate
	// never sees. It is not: P0-321's IMAGE_MODEL_PINNED forces isAutoModel
	// false for every turn carrying an image, so MODEL_UPGRADE, SGLANG_ROUTE
	// and speculative drafting cannot fire on one --
	// TestP0355ModelUpgradeCannotFireOnAnImageTurn measures that rather than
	// asserting it.
	//
	// s.getLockedModel() is the one that was still open. Every local execution
	// path applies it as the FIRST substitution it makes, before the vision
	// route and before a routing hint is resolved (server.go streaming,
	// executeLocalRequest, and now agentic). This gate applied it nowhere, so
	// with a lock set it approved the model the lock had already replaced.
	//
	// MEASURED BEFORE THE FIX -- backend default gemma3:4b, lock llama3.2:3b,
	// request model "auto":
	//
	//	gate  -> resolveVirtualModel() = gemma3:4b -> vision-capable -> ALLOWED
	//	run   -> lock wins -> ChatWithOptions("llama3.2:3b", ...) -> 200
	//
	// which is P0-321's own symptom reached through a different door.
	//
	// POST /v1/test/lock-model is admin-scoped but is registered on every
	// build, so this is live behaviour and not test-only plumbing.
	//
	// The substitution happens HERE, above visionRouteFor, because that is the
	// order the execution paths use: they take the lock at the top and only
	// then ask visionRouteFor(requestedModel). A gate that asked about the
	// pre-lock name would short-circuit on a route this request is not taking.
	// `asked` is captured before the substitution so the refusal can still name
	// what the user actually chose.
	asked := model
	model = s.lockedOrRequested(model)
	// P0-300. The short-circuit here used to be `s.visionBackend != nil`, on
	// the reasoning in the paragraph above: "a configured vision backend
	// short-circuits the whole question: the images go there, not to the chat
	// model." That was true only for a VIRTUAL model name. When the user
	// picked a model explicitly, the routing code sent the request to the
	// vision backend while leaving req.Model alone — so the images went there
	// under a model name that backend may not serve, the refusal was skipped
	// because a vision backend existed, and a text-only model could be handed
	// images with nothing left to object.
	//
	// The question is now asked of the route that will ACTUALLY be taken.
	if _, _, routed := s.visionRouteFor(model); routed {
		return false
	}
	// FINISH.md P0-321. A VIRTUAL NAME WAS EXEMPT, WHICH MADE THE GATE BLIND TO
	// THE MOST COMMON REQUEST THIS PRODUCT SERVES.
	//
	// The exemption read "a virtual name is not a model yet -- the router picks
	// one further down -- so there is nothing to ask about." The premise is
	// true and the conclusion does not follow: the router picks it further
	// down, and NOBODY ASKS AGAIN. Measured on this branch with no vision
	// backend configured and llama3.2:3b as the backend default:
	//
	//   refuseImagesModelCannotSee(images=1, model="auto") = false
	//   backend default = "llama3.2:3b"   (llm.VisionSupport: known, text-only)
	//
	// So the user attached a picture, "Auto" resolved to a model that cannot
	// read one, and the images were dropped with a 200 and an answer about
	// nothing. That is worse than the refusal this gate exists to produce.
	//
	// The row said the streaming path needed restructuring "because headers are
	// already sent". IT DOES NOT, and that was worth checking rather than
	// accepting: the resolution this gate needs is s.backend.GetDefaultModel(),
	// which is the SAME expression all three paths use
	// (server.go non-streaming, server.go streaming, agentic_handlers.go), and
	// on the streaming path sw.WriteHeaders() is 237 lines BELOW the call to
	// this helper. So the fix is not a second re-check bolted onto two paths --
	// which is how P0-280's three paths came to disagree -- it is resolving the
	// name HERE, at the one call site all three already share. No new call
	// site, no path-specific behaviour, nothing after the headers.
	//
	// resolveVirtualModel returning "" means there is no local backend to
	// resolve against, which is an absence of knowledge, not a text-only
	// verdict -- same treatment as an unknown model below.
	if model == "" || isVirtualModelName(model) {
		resolved := s.resolveVirtualModel()
		if resolved == "" {
			log.Printf("IMAGE_VISION_UNRESOLVED | requested=%s images=%d | no local backend to resolve the routing hint against; forwarding", asked, len(images))
			return false
		}
		model = resolved
	}
	supported, known := llm.VisionSupport(model)
	if !known {
		log.Printf("IMAGE_VISION_UNKNOWN | model=%s images=%d | not in llm.VisionSupport; forwarding", model, len(images))
		return false
	}
	if supported {
		return false
	}
	log.Printf("IMAGE_VISION_REFUSED | requested=%s model=%s images=%d", asked, model, len(images))
	// P0-194: a REASON, not homework. The Detail states a fact rather than
	// sending anybody to a website or a terminal.
	//
	// THERE IS A `model` EXTENSION AGAIN, AND THIS TIME THE WIRE CARRIES IT.
	//
	// The history of this comment is worth keeping, because it is a worked
	// example of a citation checked twice. It first said "the renderer turns
	// this URN plus the `model` extension into a control" -- describing a field
	// that did not exist. P0-322 caught that and replaced it with a statement
	// of the truth: six fields, no extensions map, so the model name reached
	// the client only inside the Detail prose. P0-341 then closed the gap the
	// correction exposed rather than leaving the product honest-but-lame.
	//
	// httputil.ProblemDetails now carries RFC 7807 section 3.2 extension
	// members, flattened to top level, and both constructors below set them:
	//
	//	model            the model that would actually have answered
	//	requested_model  present only when the caller named a routing hint
	//
	// So a renderer can open a picker filtered to vision-capable models from
	// the URN plus two members, with no sentence to parse. The Detail stays as
	// the fallback for a client that does not know the URN.
	// Instance is empty: this helper takes no *http.Request, and widening its
	// signature at wave close would touch all three image call sites for a
	// field that is `omitempty` and that the caller already knows (it made
	// the request). Worth adding when someone is next in these three paths.
	// P0-321: when the caller named a routing hint, saying only "llama3.2:3b
	// cannot see images" answers a question they did not ask -- they chose
	// "Auto". The refusal has to name BOTH, or the user cannot act on it.
	if asked != model {
		s.writeProblem(w, httputil.ProblemVirtualModelCannotSeeImages(asked, model, ""))
		return true
	}
	s.writeProblem(w, httputil.ProblemModelCannotSeeImages(model, ""))
	return true
}

// resolveVirtualModel reports the model a routing hint ("auto", "local", "")
// actually becomes on the local path, or "" when there is no local backend to
// ask.
//
// P0-321. This is the resolution the three image paths perform for themselves,
// hoisted so the capability gate can take its decision on the model that will
// really answer rather than on a name that is not one yet. It is deliberately
// the SAME expression they use -- s.backend.GetDefaultModel() -- and
// TestP0321EveryPathResolvesAVirtualNameTheSameWay fails the day one of them
// starts resolving differently, because at that point this gate would be
// answering about a model that is no longer the one that runs.
func (s *Server) resolveVirtualModel() string {
	s.mu.RLock()
	be := s.backend
	s.mu.RUnlock()
	if be == nil {
		return ""
	}
	return be.GetDefaultModel()
}

// lockedOrRequested applies the model lock — the FIRST substitution every local
// execution path makes to the name the caller asked for.
//
// FINISH.md P0-430. This existed three times as an inline
// `if locked := s.getLockedModel(); locked != ""` and a fourth time not at all:
//
//	server.go:3861   streaming chat      inline
//	server.go:6838   executeLocalRequest inline
//	agentic_handlers.go                  ABSENT — POST /v1/test/lock-model
//	                                     documents itself as locking "all
//	                                     Ollama requests" and this path ignored
//	                                     it, so a locked server ran two
//	                                     different models depending on whether
//	                                     tools were enabled
//	vision_policy.go the capability gate ABSENT — so the gate approved the
//	                                     model the lock had already replaced
//
// It is one function now so that "which model will actually answer" has one
// answer, which is the whole of P0-355's acceptance line. The gate is only
// correct while it asks the same question the runner does;
// TestP0430EveryPathAppliesTheModelLockTheSameWay reads all four sites and
// fails the day one of them stops going through here.
//
// A locked name is returned as-is, including a virtual one: the callers all
// resolve a routing hint immediately afterwards, so locking to "auto" means
// "whatever the backend default is", which is what it meant before.
func (s *Server) lockedOrRequested(requested string) string {
	if locked := s.getLockedModel(); locked != "" {
		return locked
	}
	return requested
}

// ---------------------------------------------------------------------------
// FINISH.md P0-300 — AN ANSWER NAMES THE MODEL THAT PRODUCED IT
// ---------------------------------------------------------------------------
//
// Three paths routed images to the vision backend, and all three did it the
// same wrong way:
//
//	if len(req.resolvedImages) > 0 && s.visionBackend != nil {
//	    ollamaClient = s.visionBackend        // backend switched, always
//	}
//	switch {
//	case isVirtualModelName(model):
//	    model = s.visionModel                 // name switched, only sometimes
//	}
//
// The two decisions were written as one and are not. Send an image with
// "auto" selected and both happen — the vision backend answers as the vision
// model, which is correct. Send an image having explicitly chosen, say,
// qwen3:8b and only the FIRST happens: the request goes to the vision
// backend carrying the name qwen3:8b.
//
// What comes back is attributed to qwen3:8b, and one of these is true:
//
//   - the vision backend does not serve that model, and the user gets a 404
//     from a server they never chose; or
//   - it does, the model has no vision projector, Ollama drops the images
//     silently, and the user is answered about pictures nobody looked at.
//
// The second is [[P1-32]]'s shape and worse than it, because there the
// substitution was automatic and here the user made a deliberate choice that
// was then quietly overridden.
//
// And the refusal that should have caught it had been switched off: the
// capability gate skipped the whole question whenever a vision backend
// existed, on the assumption that images always went there as the vision
// model. That assumption held for exactly the virtual-name case.
//
// ONE DECISION, THREE CALLERS. visionRouteFor answers "where does this request
// go, and under what name", and it never returns a backend without the name
// that belongs to it.
// ---------------------------------------------------------------------------

// visionRouteFor reports the backend and model an image-bearing request should
// use, given the model the caller asked for.
//
// routed is false when nothing should change: no vision backend configured, or
// the user chose a specific model that is not the vision model — in which case
// their choice stands and refuseImagesModelCannotSee decides whether that model
// may be handed images at all.
func (s *Server) visionRouteFor(model string) (be backend.FullBackend, resolved string, routed bool) {
	if s.visionBackend == nil || s.visionModel == "" {
		return nil, model, false
	}
	// "auto" / "local" / "" — the user asked the router to choose, so the
	// vision model IS the choice and the answer is attributed to it.
	if isVirtualModelName(model) {
		return s.visionBackend, s.visionModel, true
	}
	// An explicit pick of the vision model itself still has to reach the
	// backend that serves it.
	if model == s.visionModel {
		return s.visionBackend, s.visionModel, true
	}
	// An explicit pick of anything else is the user's decision and is kept.
	// Their model answers, or is refused for not being able to see — either
	// way the name on the answer is the name that produced it.
	return nil, model, false
}
