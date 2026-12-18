// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ollama_engine_probe.go -- FINISH.md P0-1636, the second half.
//
// `/health` carries a field called `ollama_status`, and `sidebar-footer.tsx`
// renders that one field as the product's only always-on status light, with
// the title "Local model engine not running". So the field is a claim about
// THE LOCAL OLLAMA ENGINE.
//
// It was derived from `ollamaClient.HealthCheck`, and OllamaAdapter.HealthCheck
// FOLLOWS ITS DELEGATE. The moment chat is retargeted -- which is the normal
// case, since adoptChatBackend retargets on every successful sweep -- that
// probe stops describing Ollama and starts describing whatever chat was
// pointed at, without the field's name, its documentation or its renderer
// changing. Two facts wearing one name, which is the row's own rule.
//
// This interface is the separation. `HealthCheck` answers "can chat be
// served?" and follows the delegate, which is correct for what it is used for.
// `OllamaEngineHealth` answers "is the local Ollama engine running?" and never
// follows the delegate, which is what `ollama_status` and the sidebar light
// have always meant.
//
// It is an OPTIONAL interface on purpose. A server configured with
// RIGRUN_MODEL_BACKEND=llamacpp has no Ollama in it at all, does not implement
// this, and /health then reports `ollama_status: "not_configured"` -- a field
// with no subject saying nothing, rather than reporting some other server's
// liveness under Ollama's name. That was the previous behaviour and it is the
// same defect in the other direction.

package backend

import "context"

// OllamaEngineProbe is a backend that contains a real Ollama engine and can
// report on it independently of where chat has been retargeted.
type OllamaEngineProbe interface {
	// OllamaEngineHealth reports whether the LOCAL OLLAMA ENGINE is answering.
	// Never follows a chat delegate.
	OllamaEngineHealth(ctx context.Context) error
}

// Compile-time proof. If OllamaAdapter ever stops implementing this, /health
// silently falls back to reporting `not_configured` for a machine that does
// have Ollama on it, and the status light goes dark for everyone. A build
// failure is the cheaper way to find that out.
var _ OllamaEngineProbe = (*OllamaAdapter)(nil)

// OllamaEngineHealth probes the Ollama engine this adapter was built around,
// whatever chat is currently pointed at.
//
// `a.client` is fixed for the life of the adapter -- RetargetChat installs a
// delegate beside it and never replaces it -- so this needs no lock, for the
// same reason Inner() needs none.
func (a *OllamaAdapter) OllamaEngineHealth(ctx context.Context) error {
	return a.client.CheckRunning(ctx)
}
