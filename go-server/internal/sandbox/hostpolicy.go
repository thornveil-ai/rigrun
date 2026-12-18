// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"fmt"
	"strings"
)

// HOST EXECUTION POLICY (P0-6)
//
// The container sandbox is the security boundary this package documents: a
// classification decides the container's network posture, and SECRET or above
// decides that no container is created at all. None of that survives when
// Docker is absent, because the host fallback is a different execution
// environment that cannot offer any of it — the host process has a network
// stack, and nothing about running python on the host is derived from a
// classification.
//
// On a machine with no Docker the fallback is not a rare edge case, it is the
// only path that ever runs. So the fallback needs its own authorization, and
// that authorization must be a deliberate operator decision rather than an
// implicit consequence of Docker being missing.
//
// The rules, in order of authority:
//
//  1. SECRET, TOP SECRET and any unrecognised marking may not execute code in
//     ANY environment. No setting relaxes this; it is the same refusal
//     SecurityArgsForClassification already made for the container path.
//  2. CUI/FOUO requires an air gap. A container supplies one with
//     --network none. The host does not, so CUI host execution is refused
//     unless the operator states that the host itself is air-gapped.
//  3. UNCLASSIFIED host execution is permitted by default, which is what
//     RigRun has always done and what document generation depends on.

// HostExecutionPolicy is how far an operator has authorised code execution
// directly on the host, for use when no container sandbox is available.
type HostExecutionPolicy int

const (
	// HostExecutionNever refuses all host execution. Code runs in a container
	// or it does not run. Correct for any deployment that can guarantee Docker.
	HostExecutionNever HostExecutionPolicy = iota

	// HostExecutionUnclassified permits host execution of UNCLASSIFIED code
	// only. This is the default.
	HostExecutionUnclassified

	// HostExecutionCUI additionally permits CUI/FOUO code on the host. The
	// operator is asserting that the host is itself air-gapped, because the
	// host cannot reproduce the container's --network none.
	HostExecutionCUI
)

// DefaultHostExecutionPolicy is what applies when nothing is configured.
const DefaultHostExecutionPolicy = HostExecutionUnclassified

// HostExecutionPolicyValues lists every accepted setting, so error messages and
// documentation cannot drift from the parser.
func HostExecutionPolicyValues() []string {
	return []string{"never", "unclassified", "cui"}
}

// String returns the value an operator writes in configuration.
func (p HostExecutionPolicy) String() string {
	switch p {
	case HostExecutionNever:
		return "never"
	case HostExecutionUnclassified:
		return "unclassified"
	case HostExecutionCUI:
		return "cui"
	default:
		return fmt.Sprintf("HostExecutionPolicy(%d)", int(p))
	}
}

// ParseHostExecutionPolicy reads an operator-supplied setting. An empty string
// is an error rather than the default, so callers decide explicitly whether
// "unset" means "use the default" or "the operator wrote something empty".
func ParseHostExecutionPolicy(raw string) (HostExecutionPolicy, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "never":
		return HostExecutionNever, nil
	case "unclassified":
		return HostExecutionUnclassified, nil
	case "cui":
		return HostExecutionCUI, nil
	default:
		return 0, fmt.Errorf("unknown host execution policy %q (valid: %s)",
			raw, strings.Join(HostExecutionPolicyValues(), ", "))
	}
}

// ExecutionRefusal is a refusal to run code, carrying enough detail for an
// HTTP response that tells the caller what to change.
//
// It is a distinct type because a refusal is not a failure: nothing went
// wrong, the request was declined on policy, and the handler needs to say so
// with a 403 rather than a 500.
type ExecutionRefusal struct {
	// Classification is the marking as the caller supplied it.
	Classification string
	// Reason states what the policy is.
	Reason string
	// Remedy names the setting or condition that would change the answer.
	// Empty when nothing legitimately would.
	Remedy string

	// Retryable reports that the SAME request, unchanged, may well be allowed
	// on a second attempt.
	//
	// P0-1500. Every refusal this type carried until now was a policy verdict:
	// the classification is SECRET, the policy is `never`. Retrying those is
	// pointless and the HTTP layer answers 403 for them. The unknown-isolation
	// refusal is the opposite — nothing is wrong with the request, the server
	// could not measure something, and the measurement takes ~183 ms — so it
	// answers 503 with Retry-After. Collapsing the two would tell a user their
	// code is forbidden when it is merely unconfirmed, which is the same
	// "could not check reported as a verdict" this row exists to remove.
	Retryable bool
}

func (e *ExecutionRefusal) Error() string {
	msg := fmt.Sprintf("code execution refused at classification %q: %s",
		e.Classification, e.Reason)
	if e.Remedy != "" {
		msg += " (" + e.Remedy + ")"
	}
	return msg
}

// newUnknownIsolationRefusal is what a user is told when this server could not
// determine whether their code would be isolated.
//
// FINISH.md P0-1500. It lives beside the other refusals rather than in
// hostexec_gate.go, where the rule that produces it lives, because this file is
// where every sentence this package shows a user already is — and one
// capability with its text in two places is the defect this repository has
// filed more often than any other.
//
// The remedy hands over NO HOMEWORK, per the owner's rule: no other application
// to go and operate, no file to hand-edit, no command to type. What it offers
// is the action the user already has, plus the fact that it is likely to work —
// the probe is 183 ms median, and the engine answering EITHER WAY restores
// normal behaviour, so there is no state the user's own next action cannot
// clear.
func newUnknownIsolationRefusal(classification string) *ExecutionRefusal {
	return &ExecutionRefusal{
		Classification: classification,
		Reason: "this machine's container engine did not answer within " + ProbeBudget.String() +
			", so RigRun cannot tell whether your code would run inside a container or on this " +
			"computer. It has not been run",
		Remedy: "run it again — the check usually answers in well under a second, and RigRun will " +
			"use a container if one is there. If the engine answers that it is stopped, this code " +
			"runs here again under the classifications sandbox.host_execution permits",
		// A retry is the point, so the HTTP layer answers 503 with Retry-After
		// rather than 403. This is not a policy refusal and must not be
		// rendered as one.
		Retryable: true,
	}
}

// classificationTier is the execution-relevant grouping of a marking.
type classificationTier int

const (
	tierUnclassified classificationTier = iota
	tierCUI
)

// classifyForExecution maps a marking to its tier, or returns the refusal that
// applies to markings which may not execute code at all.
//
// This is the single source of truth for that decision: both
// SecurityArgsForClassification (container path) and AuthorizeHostExecution
// (host path) go through it, so the two cannot disagree about SECRET.
func classifyForExecution(classification string) (classificationTier, error) {
	switch strings.ToUpper(strings.TrimSpace(classification)) {
	case "UNCLASSIFIED", "U", "":
		return tierUnclassified, nil

	case "CUI", "FOUO", "CUI//SP-EXPT", "CUI//SP-PRVCY":
		return tierCUI, nil

	case "SECRET", "S":
		return 0, fmt.Errorf("code execution not permitted at SECRET classification level")

	case "TOPSECRET", "TS", "TS//SCI":
		return 0, fmt.Errorf("code execution not permitted at TOP SECRET classification level")

	default:
		// Unknown classification — block by default (fail-closed)
		return 0, fmt.Errorf("unknown classification level %q: code execution blocked (fail-closed)", classification)
	}
}

// ClassificationPermitsExecution reports whether code carrying this marking may
// be executed at all, in any environment. The answer is not configurable.
//
// Call this before consulting any configuration, so that an unreadable config
// file can never become the reason a SECRET payload was evaluated.
func ClassificationPermitsExecution(classification string) error {
	if _, err := classifyForExecution(classification); err != nil {
		return &ExecutionRefusal{
			Classification: classification,
			Reason:         err.Error(),
			// Deliberately no remedy: nothing an operator can set changes this.
		}
	}
	return nil
}

func newAirGappedHostExecutionRefusal(classification string) *ExecutionRefusal {
	reason := "Air-gapped mode is on and code run on this machine can reach the network"
	return &ExecutionRefusal{
		Classification: classification,
		Reason:         reason,
	}
}

// AuthorizeHostExecution reports whether code carrying this marking may run
// directly on the host under the given policy. A nil return is the only
// authorization to use the host executor.
func AuthorizeHostExecution(classification string, policy HostExecutionPolicy) error {
	tier, err := classifyForExecution(classification)
	if err != nil {
		return &ExecutionRefusal{Classification: classification, Reason: err.Error()}
	}

	if policy == HostExecutionNever {
		return &ExecutionRefusal{
			Classification: classification,
			Reason:         "no container sandbox is available and host execution is disabled",
			// P0-194 / P0-353. This used to read "start Docker so the sandbox
			// can be used, or set sandbox.host_execution in
			// ~/.rigrun/config.toml" -- an instruction to go and operate a
			// different application, followed by an instruction to hand-edit a
			// file. RigRun cannot start Docker and does not send people to a
			// terminal, so it says what WOULD change the answer as a fact about
			// the system rather than as a job. The setting is named because an
			// operator refusing to name the policy that refused is worse; what
			// is removed is the imperative and the file path.
			Remedy: "code will run here again when this machine's container engine is reachable; " +
				"until then only the classifications sandbox.host_execution permits may run, and it " +
				"currently permits none",
		}
	}

	switch tier {
	case tierUnclassified:
		return nil
	case tierCUI:
		if policy == HostExecutionCUI {
			return nil
		}
		return &ExecutionRefusal{
			Classification: classification,
			Reason: "CUI requires the container air gap (--network none), which host execution cannot provide; " +
				"host execution is currently limited to " + policy.String(),
			// Same rewrite as above. The CUI case additionally has to convey
			// that widening the policy is an ASSERTION about the host, not a
			// convenience toggle -- the container's --network none is the thing
			// being given up.
			Remedy: "code marked CUI will run here when this machine's container engine is reachable. " +
				"The only alternative is an operator widening sandbox.host_execution to \"cui\", which " +
				"asserts that this host is itself air-gapped, because the container's network isolation " +
				"is what would otherwise be providing that",
		}
	}

	// Unreachable: classifyForExecution returns an error for every other tier.
	return &ExecutionRefusal{
		Classification: classification,
		Reason:         "no host execution rule covers this classification",
	}
}
