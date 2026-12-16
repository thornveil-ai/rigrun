// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// "Still looking" and "looked and found nothing" are DIFFERENT ANSWERS, and
// after P0-174 they are different answers a client can get at.
//
// P0-161 gave startup a phase channel: while the boot gate owns the socket,
// every request is answered 503 with the phase that is running. P0-174 moves
// the model-server sweep OFF that path, and the moment it does the phase
// channel can no longer carry it -- the sweep now routinely outlives the gate,
// and the gate stops answering the instant the real handler is promoted. A
// client that saw 200 would have no way to ask "is it still looking?".
//
// So the search reports through the channel that exists after promotion, which
// is /health, and it follows the rule memory_status (P3-22) and rolling_alias
// (P3-82) already set: when only the server knows which case it is in, the
// server says so, rather than leaving a client to infer it from a probe. The
// desktop can now render "Looking for a model server (12s)" and, when that ends
// without a find, "No model server found" -- two sentences that used to be the
// same blank chat box.
//
// FOUR STATES, and each one is a thing that actually happened:
//
//	ready      the configured backend answered its /v1/models probe at startup.
//	           No sweep ran. This is the common case and it costs 2s at most.
//	searching  the configured backend did not answer and the sweep is running
//	           right now. ElapsedMS is how long it has been looking.
//	adopted    the sweep found a model server and chat was retargeted at it.
//	           BaseURL and Model name what answered. ElapsedMS is how long the
//	           search took.
//	none       the sweep finished and nothing anywhere answered. Chat will fail
//	           until a model server appears; the UI should say so now rather
//	           than let the user discover it by sending a message.
// ---------------------------------------------------------------------------

// Chat-backend search states, as reported on /health.
const (
	ChatBackendReady     = "ready"
	ChatBackendSearching = "searching"
	ChatBackendAdopted   = "adopted"
	ChatBackendNone      = "none"
)

// ChatBackendHealth is the wire shape of the chat-backend search.
type ChatBackendHealth struct {
	// State is one of the four constants above.
	State string `json:"state"`
	// BaseURL is the address chat is pointed at right now. Always present:
	// even in state "none" it names the address that will be retried, which is
	// what a user needs in order to check it themselves.
	BaseURL string `json:"base_url,omitempty"`
	// Model is the model chat will use, when one is known.
	//
	// FINISH.md P3-2706. This is the model IN USE, which is not always the
	// model that was configured. cmd/serve substitutes an installed model when
	// the configured default is not installed -- a reasonable behaviour -- and
	// used to do it while /health went on publishing the requested name with
	// `"state":"ready"`. Measured in one run with RIGRUN_DEFAULT_MODEL set to
	// an uninstalled model: /health said `ready` for it, /v1/models listed the
	// substitute, and POST /v1/chat/completions naming the configured model
	// answered 502 in 0.07 s. Three answers to "which model", and the only one
	// a user could act on was the one nobody published.
	Model string `json:"model,omitempty"`

	// ModelRequested is the CONFIGURED model, present only when it differs
	// from Model -- that is, only when a substitution actually happened.
	//
	// Its presence is the signal, the same way Degraded's is on HealthResponse:
	// a client that sees this key knows the name it configured is not the name
	// that will answer, and a client that does not see it is looking at a
	// server that substituted nothing. Omitted rather than echoed, so the
	// ordinary case carries no field a reader has to compare.
	ModelRequested string `json:"model_requested,omitempty"`
	// ElapsedMS is how long the search has been running (searching) or how long
	// it took (adopted, none). Zero for ready, because no search ran.
	ElapsedMS int64 `json:"elapsed_ms"`
	// Detail is a sentence for a human.
	Detail string `json:"detail,omitempty"`
}

// ChatBackendStatus is the live state of the chat-backend search.
//
// Created in cmd/serve BEFORE the Server exists, because the goroutine that
// writes it starts before the Server is built; handed to the Server through
// ServerConfig so /health can read it. One object, one writer, many readers.
type ChatBackendStatus struct {
	mu        sync.RWMutex
	state     string
	baseURL   string
	model     string
	detail    string
	startedAt time.Time
	endedAt   time.Time
}

// NewChatBackendStatus returns a status that has not searched for anything yet.
//
// It starts in "searching" rather than "ready" deliberately: cmd/serve decides
// which case it is in a few lines later, and a status object that claimed
// readiness before anyone had probed anything would report a fact nobody had
// established. Overreporting health is the P0-161 failure with a different
// subject.
func NewChatBackendStatus(baseURL, model string) *ChatBackendStatus {
	return &ChatBackendStatus{
		state:     ChatBackendSearching,
		baseURL:   baseURL,
		model:     model,
		detail:    "checking whether the configured model server answers",
		startedAt: time.Now(),
	}
}

// Ready records that the configured backend answered and no search is needed.
func (c *ChatBackendStatus) Ready(baseURL, model string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state = ChatBackendReady
	c.baseURL = baseURL
	c.model = model
	c.detail = "the configured model server answered"
	c.endedAt = c.startedAt // elapsed 0: nothing was searched for
}

// Searching records that the sweep has started, and restarts the clock.
func (c *ChatBackendStatus) Searching(detail string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state = ChatBackendSearching
	c.detail = detail
	c.startedAt = time.Now()
	c.endedAt = time.Time{}
}

// Adopted records that a model server was found and chat was retargeted at it.
func (c *ChatBackendStatus) Adopted(baseURL, model, detail string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state = ChatBackendAdopted
	c.baseURL = baseURL
	c.model = model
	c.detail = detail
	c.endedAt = time.Now()
}

// None records that the sweep finished having found nothing.
func (c *ChatBackendStatus) None(detail string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state = ChatBackendNone
	c.detail = detail
	c.endedAt = time.Now()
}

// Snapshot is the current state, for /health.
func (c *ChatBackendStatus) Snapshot() ChatBackendHealth {
	if c == nil {
		// A server built without one is not lying about the search, it simply
		// has no search to report. Saying "ready" would be the lie.
		return ChatBackendHealth{State: ChatBackendReady}
	}
	c.mu.RLock()
	defer c.mu.RUnlock()

	end := c.endedAt
	if end.IsZero() {
		end = time.Now()
	}
	return ChatBackendHealth{
		State:     c.state,
		BaseURL:   c.baseURL,
		Model:     c.model,
		ElapsedMS: end.Sub(c.startedAt).Milliseconds(),
		Detail:    c.detail,
	}
}
