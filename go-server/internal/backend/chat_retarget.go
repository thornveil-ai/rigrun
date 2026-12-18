// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

// ---------------------------------------------------------------------------
// Pointing chat at a different model server WITHOUT replacing the object that
// every consumer is already holding.
//
// FINISH.md P0-174. cmd/serve used to resolve the chat backend BEFORE it built
// one: it swept the machine for a model server, made every advertised model
// complete a chat round-trip, and only then called backend.New with the answer.
// Measured on a fresh profile on the author's workstation, with a local Ollama
// serving four models, that sweep ran for the whole of its 60-SECOND budget and
// /health first answered 200 at 71.5 s. The number is not the point: the number
// is set by how many model servers are reachable and how slow they are, which
// means OTHER PEOPLE'S HARDWARE decided when this desktop app was ready.
//
// The sweep has to move off the startup path. The moment it does, the backend
// object has to exist before its address is known, so the address has to be
// changeable afterwards. That is what this file is.
//
// WHY RETARGET AND NOT A WRAPPER
// ------------------------------
// The obvious shape is a FullBackend wrapper holding a swappable inner. It does
// not work here, and the reason is worth writing down because it compiles
// perfectly and fails at runtime:
//
//	internal/server/research_handlers.go:214   b.(*backend.OllamaAdapter)
//	internal/server/server.go:7321, 7381       ollamaClient.(backend.ModelPuller)
//	internal/training/trainer.go:357           t.backend.(backend.ModelRegistrar)
//
// The first is a CONCRETE type assertion: a wrapper is not an *OllamaAdapter,
// so the research pipeline silently stops learning the Ollama URL. The other
// three are OPTIONAL-interface assertions used as capability probes, and a
// wrapper gets them exactly backwards — if it declares the methods the
// assertion always succeeds (so a llama.cpp backend advertises model pulling it
// cannot do), and if it does not, Ollama loses model pull and delete entirely.
//
// Swapping the Server's backend FIELD is no better: `s.backend` is read without
// the lock at roughly twenty call sites in internal/server, so a background
// writer turns twenty reads into data races.
//
// So nothing swaps. The pointer every consumer holds stays the same object for
// the life of the process, its concrete type never changes, and what changes is
// the address INSIDE it, under that object's own lock.
//
// WHY *OllamaAdapter NEEDS THIS TOO — the case the first scoping pass missed
// -----------------------------------------------------------------------------
// It is tempting to put Retarget only on *LlamaCppClient, on the grounds that
// resolveChatBackend's substitution path always ends at BackendVLLM and vLLM is
// served by LlamaCppClient. That is true of the DESTINATION and says nothing
// about the ORIGIN, and the origin is what exists when the sweep starts.
//
//	rigrun-desktop/electron/main/backend-process.ts:568
//	  if (!backendEnv.RIGRUN_MODEL_BACKEND) backendEnv.RIGRUN_MODEL_BACKEND = 'ollama';
//
// The desktop sets it on EVERY launch. So in the one configuration this item
// exists for, the backend that exists when the sweep starts is an
// *OllamaAdapter, and a Retarget that only knows about *LlamaCppClient would
// adopt nothing at all on the desktop.
//
// An *OllamaAdapter cannot BECOME a llama.cpp client — that is the concrete
// type consumers assert on. It delegates instead: chat, streaming and model
// listing go to an OpenAI-compatible client once one is adopted, while model
// pull, delete, register and process control stay on the real Ollama the user
// has installed. That split is not a compromise, it is the correct answer.
// Those are MANAGEMENT operations against the local Ollama, and they have
// nothing to do with which server is answering chat. It is also strictly better
// than the behaviour it replaces: resolveChatBackend used to throw the whole
// OllamaAdapter away on substitution, which is why a desktop that adopted a
// remote vLLM answered 501 "Backend does not support model pulling" for the
// rest of the session.
// ---------------------------------------------------------------------------

// ChatRetargeter is a backend whose chat traffic can be pointed at a different
// model server after it has been constructed and handed out.
//
// Implemented by both concrete backends, so a caller never has to know which
// one it is holding:
//
//	*LlamaCppClient  changes its own base URL and default model.
//	*OllamaAdapter   delegates chat to an OpenAI-compatible client, keeping
//	                 Ollama management pointed at the local Ollama.
type ChatRetargeter interface {
	// RetargetChat points chat, streaming and model listing at baseURL,
	// defaulting to model. baseURL must be an OpenAI-compatible root WITHOUT a
	// trailing /v1 — the same shape backend.Config.BaseURL carries.
	//
	// Safe to call while requests are in flight. Requests already issued finish
	// against the old address; every request started afterwards uses the new
	// one. There is no instant at which the backend has no address.
	RetargetChat(baseURL, model string)

	// ChatTarget is the address chat is going to right now, for logging and for
	// /health to report something the user can check.
	ChatTarget() string
}

// Compile-time proof that both concrete backends are retargetable. If either
// one stops being, the async startup in cmd/serve adopts nothing and says
// nothing, so this is a build failure rather than a silent regression.
var (
	_ ChatRetargeter = (*LlamaCppClient)(nil)
	_ ChatRetargeter = (*OllamaAdapter)(nil)
)
