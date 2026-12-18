// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"sync"

	"github.com/thornveil-ai/rigrun/internal/router"
)

// ---------------------------------------------------------------------------
// THE CLASSIFIER CAN ARRIVE AFTER BOOT — FINISH.md P0-182.
//
// WHAT WAS WRONG
// --------------
// cmd/serve builds the LLM query classifier once, from the model list it has at
// that instant:
//
//	classifierModel := findClassifierModel(models)   // models is empty
//	...
//	log.Printf("LLM classifier: using keyword fallback (...not found)")
//
// When nothing answered at boot, `models` is empty, no classifier is built, and
// `s.llmClassifier` stays nil for the life of the process. Every request then
// takes the `router.KeywordFallback` branch.
//
// That sentence was HONEST at the instant it was printed — P0-174 wrote the
// comment above `models` precisely so it would be — and it stops being true
// thirty seconds later. P0-174's other half is a background sweep that keeps
// looking and adopts a model server whenever one appears, without a restart.
// So the normal fresh-install order (launch RigRun, then start Ollama) produces
// a server that chats fine, through a model it found by itself, and routes
// every query with keyword matching until somebody restarts it. Nothing on
// screen says so.
//
// WHY A HOLDER AND NOT A SETTER ON Server
// ---------------------------------------
// The adoption goroutine starts in cmd/serve before the Server exists — that
// ordering is the point of P0-174, and delaying the sweep until after the
// stores are open would give some of it back. So the thing both halves share
// has to be older than the Server. This is it: created first, handed to the
// sweep as the place to put an answer and to the Server as the place to read
// one.
//
// WHY SetIfEmpty AND NOT Set ON THE ADOPTION PATH
// -----------------------------------------------
// Re-initialisation exists to fill an ABSENCE. A classifier already running —
// in particular one on its own server via RIGRUN_CLASSIFIER_URL, which has
// nothing to do with which chat backend got adopted — is a working thing, and
// replacing it because an unrelated search finished would be this fix
// overreaching into a decision it has no information about.
// ---------------------------------------------------------------------------

// ClassifierSlot holds the LLM query classifier, which may be installed after
// the server is already serving requests.
//
// The zero value is not usable; call NewClassifierSlot.
type ClassifierSlot struct {
	mu sync.RWMutex
	c  *router.LLMClassifier
}

// NewClassifierSlot returns a slot holding c, which may be nil for "none yet".
func NewClassifierSlot(c *router.LLMClassifier) *ClassifierSlot {
	return &ClassifierSlot{c: c}
}

// Get is the classifier to use right now, or nil when there is none.
//
// nil is a real answer and callers must handle it: it means keyword routing,
// which is what the server does while no model server has been found.
func (s *ClassifierSlot) Get() *router.LLMClassifier {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.c
}

// Set installs c unconditionally. For the boot path, which owns the decision.
func (s *ClassifierSlot) Set(c *router.LLMClassifier) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.c = c
}

// SetIfEmpty installs c only when the slot holds nothing, and reports whether
// it did. For the adoption path — see the header for why it does not replace a
// classifier that is already working.
//
// A nil c installs nothing and reports false: "the search found a model server
// but still could not build a classifier from it" is a real outcome, and
// returning true for it would make the caller log a change that did not happen.
func (s *ClassifierSlot) SetIfEmpty(c *router.LLMClassifier) bool {
	if s == nil || c == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.c != nil {
		return false
	}
	s.c = c
	return true
}
