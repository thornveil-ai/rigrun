// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"errors"
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// P0-6: HOST CODE EXECUTION MUST RESPECT CLASSIFICATION
//
// Every codegen path in this package chooses between two execution
// environments: a Docker container whose network posture is derived from the
// request's classification, and a python process on the host, which has no
// such property. Before this file existed the second choice was made silently
// whenever Docker was missing, and it skipped sandbox.ValidateCode entirely.
// The SECRET refusal in sandbox.SecurityArgsForClassification was reachable
// only through container creation, so on a machine with no Docker — which is
// every machine that has not installed it, including the one this was found on
// — SECRET code was executed on the host.
//
// This file used to be the single gate, and P0-37 is what "single gate in this
// package" turned out to be worth: the agentic loop and Code Mode reach the
// same executors from this same package and never called it. The rule now
// lives in internal/sandbox and is invoked by tools.Executor.execute, which
// every tool call goes through. What remains here is the HTTP shape of a
// refusal -- a 403 with a remedy -- and the two codegen routes, which build
// CodeInterpreterExecutor themselves rather than going through the registry.

// hostExecutionEnv is an alias for the override this package's tests set.
//
// P0-37 moved the setting and its resolution into internal/sandbox, alongside
// the rule they feed, so that internal/tools can reach the same gate. An alias
// rather than a second literal, because two spellings of an environment
// variable name is how one of them stops working.
const hostExecutionEnv = sandbox.HostExecutionEnv

// authorizeHostExecution is this package's entry to the gate.
//
// The rule itself lives in internal/sandbox now. It was moved because three
// HTTP handlers here were the only things that ever invoked it, and two other
// paths to the same executors -- the agentic loop and Code Mode -- were not
// among them. tools.Executor.execute invokes it for every tool call, so this
// function is no longer the enforcement point; it is the point at which THIS
// package's routes answer with an RFC 7807 problem instead of a Result.
//
// It stays because the codegen routes construct CodeInterpreterExecutor
// directly rather than going through tools.Executor, and because a 403 with a
// remedy is a better answer to an HTTP client than a failed tool result.
func (s *Server) authorizeHostExecution(classification string) error {
	return sandbox.AuthorizeHostExecutionForClassification(classification)
}

// authorizeHostFallback is the gate for "run this on the user's machine BECAUSE
// no container was used", and it carries the engine reading that led here.
//
// FINISH.md P0-1500. The two codegen routes used to reach the host path on
// `!mgr.IsAvailable()`, and that bool merged "the engine said no" with "the
// engine said nothing". P0-1340 measured the second case at 7.5% of fresh
// readings on a HEALTHY engine with 14 containers running, and this is the
// caller it reaches: the one that then executes the user's code on the user's
// own filesystem. The premise the host-execution policy was configured against
// — that there is no container to be had — was never established in that case.
//
// The engine status is a parameter rather than something this function fetches
// because the branch that chose the host is the thing being audited: a call
// site that cannot say WHY it is here is a call site that has assumed.
func (s *Server) authorizeHostFallback(classification string, engine sandbox.EngineStatus) error {
	return sandbox.AuthorizeHostFallback(classification, engine)
}

// codegenEngineStatus asks the manager the execution routes actually use.
//
// A nil manager is EngineUnreachable, not EngineUnknown, and the distinction is
// deliberate: nothing is wired, so there is no container backend to be
// uncertain ABOUT. That is the same call /health's `not_configured` makes
// (sandboxIsolationPosture), so the two cannot disagree.
func (s *Server) codegenEngineStatus() sandbox.EngineStatus {
	if s.codegenEngineStatusFn != nil {
		return s.codegenEngineStatusFn()
	}
	mgr := s.getSandboxManager()
	if mgr == nil {
		return sandbox.EngineUnreachable
	}
	return mgr.ContainerEngine()
}

// isolationUnknownProblemType is the RFC 7807 type for a refusal caused by the
// server being unable to determine whether a container is available.
//
// Distinct from executionRefusalProblemType on purpose. That one means "this
// code may not run here" — a durable policy answer a client should stop
// retrying. This one means "this server could not check", the third exit code
// WAVES.md insists on, and a client SHOULD retry it.
const isolationUnknownProblemType = "urn:rigrun:error:sandbox:isolation_unknown"

// requestClassification reads the marking a request carries.
//
// One function so the routes cannot drift. /v1/codegen/execute and
// /v1/tools/{name}/execute must hand AuthorizeHostExecution the SAME string for
// the same header, or "both routes agree" holds only for the markings someone
// happened to test: the raw header goes to sandbox.classifyForExecution, which
// fails closed on anything it does not recognise, whereas passing a
// server-normalised level would quietly turn an unrecognised marking into CUI
// and answer differently.
//
// The default is UNCLASSIFIED, which is what the container path assumes too.
func requestClassification(r *http.Request) string {
	if r == nil {
		return sandbox.DefaultClassification
	}
	if c := r.Header.Get("X-Classification"); c != "" {
		return c
	}
	return sandbox.DefaultClassification
}

// executionRefusalProblemType is the RFC 7807 type clients match on. It is
// distinct from an execution failure: the code was never run.
const executionRefusalProblemType = "urn:rigrun:error:execution:classification_forbidden"

// writeExecutionRefusal answers a refusal with 403 and enough detail for the
// caller to know what would change the answer.
func (s *Server) writeExecutionRefusal(w http.ResponseWriter, r *http.Request, err error) {
	instance := ""
	if r != nil && r.URL != nil {
		instance = r.URL.Path
	}

	// P0-1500. A refusal that a retry may well clear is not a 403. Answering
	// "forbidden" to a user whose only problem is that this server could not
	// reach its own container engine tells them their code is not allowed,
	// which is false, and gives a client no reason to try again — so the
	// product would look permanently broken for a condition that clears in
	// 183 ms. Retry-After is one second, which is ~5x the measured probe.
	var refusal *sandbox.ExecutionRefusal
	if errors.As(err, &refusal) && refusal.Retryable {
		w.Header().Set("Retry-After", "1")
		s.writeProblem(w, &ProblemDetails{
			Type:     isolationUnknownProblemType,
			Title:    "Container Isolation Could Not Be Determined",
			Status:   http.StatusServiceUnavailable,
			Detail:   err.Error(),
			Instance: instance,
		})
		return
	}

	s.writeProblem(w, &ProblemDetails{
		Type:     executionRefusalProblemType,
		Title:    "Code Execution Refused",
		Status:   http.StatusForbidden,
		Detail:   err.Error(),
		Instance: instance,
	})
}

// normalizeClassificationForLog keeps an attacker-supplied header out of the
// log verbatim while still recording what was asked for.
//
// One implementation, in internal/sandbox, so that a marking is spelled the
// same way in the codegen refusal log and in the tool-executor refusal log.
func normalizeClassificationForLog(classification string) string {
	return sandbox.NormalizeClassificationForLog(classification)
}
