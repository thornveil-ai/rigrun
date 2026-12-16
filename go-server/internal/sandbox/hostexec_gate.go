// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/offline"
)

// P0-37: THE HOST-EXECUTION GATE IS A GATE, NOT A FLAG SOMEONE REMEMBERS
//
// tools.Tool.RunsCodeOnHost marked the tools that spawn a process on this
// machine, and three HTTP handlers checked it: POST /v1/tools/{name}/execute
// and the two codegen routes. The agentic loop and Code Mode reach the SAME
// tools.CodeInterpreterExecutor and the SAME BashExecutor through neither, so
// a CUI payload that POST /v1/tools/CodeInterpreter/execute refused would have
// run on those two paths. Three callers remembered; two did not.
//
// That is the shape of P0-33 (ValidateSecurityProfile with zero callers), P0-8
// (an enforcer holding a nil logger) and P0-34 (a permission callback nothing
// reached). A control every caller must remember to invoke is not a control,
// it is a convention, and the next tool marked RunsCodeOnHost inherits whatever
// the convention was that week.
//
// So this file holds the whole rule, and tools.Executor.execute -- the one
// function every tool call in the process goes through -- invokes it. The
// classification travels in the context rather than as an argument, because
// the executor is called from a TUI, an agentic loop, a Code Mode runner and
// four HTTP handlers, and threading a string through all of them is the same
// bet on everyone remembering that this is meant to end.
//
// The parts were already here; only the policy resolver moved, out of
// internal/server, so that internal/tools can reach it. internal/sandbox
// imports internal/config and nothing else internal, and internal/config
// imports only internal/util, so there is no cycle.

// HostExecutionEnv overrides the configured host execution policy.
//
// It exists for the same reason RIGRUN_SESSION_TIMEOUT does: an operator
// running the binary from a service unit or a container should be able to set
// a security posture without editing a file in a home directory that may not
// exist yet. The configuration file remains the documented home of the
// setting.
const HostExecutionEnv = "RIGRUN_SANDBOX_HOST_EXECUTION"

// DefaultClassification is the marking assumed when a caller supplies none.
//
// It matches what the container path assumes and what the X-Classification
// header defaults to, so the answer does not depend on which of the two
// execution environments a request happened to reach.
const DefaultClassification = "UNCLASSIFIED"

// classificationCtxKey is the context key carrying the marking a unit of work
// runs under. Unexported, so the only way to set it is WithClassification.
type classificationCtxKey struct{}

// WithClassification records the marking this context's work carries.
//
// One writer per entry point: the HTTP layer sets it from X-Classification in
// middleware, so every handler-derived context -- including the detached ones
// Code Mode and the agentic loop build with context.WithoutCancel and
// context.WithTimeout, both of which preserve values -- carries it without any
// handler doing anything.
func WithClassification(ctx context.Context, classification string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	c := strings.TrimSpace(classification)
	if c == "" {
		c = DefaultClassification
	}
	return context.WithValue(ctx, classificationCtxKey{}, c)
}

// ClassificationFromContext reports the marking, or DefaultClassification when
// nothing set one.
//
// Absent is UNCLASSIFIED rather than a refusal on purpose, and the purpose is
// narrow: the TUI and the local CLI have no request and no header, and there
// is no marking for them to have carried. Refusing there would disable
// document generation on every developer machine, and a control that gets
// switched off is worth less than one that is accurate. What "absent" must
// never mean is "skip the gate" -- the policy half still applies, so an
// operator who set sandbox.host_execution to never gets never, on every path,
// including the ones with no HTTP request behind them.
func ClassificationFromContext(ctx context.Context) string {
	if ctx == nil {
		return DefaultClassification
	}
	if c, ok := ctx.Value(classificationCtxKey{}).(string); ok && c != "" {
		return c
	}
	return DefaultClassification
}

// ResolveHostExecutionPolicy reports the configured policy and where it came
// from.
//
// It never guesses. An unparseable setting is an error rather than a silent
// fall back to the default, because the default is more permissive than
// "never" and an operator who typed "nevr" asked for less execution, not more.
func ResolveHostExecutionPolicy() (HostExecutionPolicy, string, error) {
	if raw := strings.TrimSpace(os.Getenv(HostExecutionEnv)); raw != "" {
		policy, err := ParseHostExecutionPolicy(raw)
		if err != nil {
			return 0, "", fmt.Errorf("%s=%q: %w", HostExecutionEnv, raw, err)
		}
		return policy, HostExecutionEnv, nil
	}

	cfg, err := config.Load()
	if err != nil {
		// Fail closed, and say why. Reading a broken configuration and
		// carrying on with a default would run code on the host under a policy
		// nobody chose.
		//
		// FINISH.md P0-440 / P0-354 / P0-194. THIS WAS NOT A LOG LINE. It used
		// to read "(fix ~/.rigrun/config.toml, or set
		// RIGRUN_SANDBOX_HOST_EXECUTION)", and this function's error travels:
		// AuthorizeHostExecutionForClassification copies it into
		// ExecutionRefusal.Reason, ExecutionRefusal.Error() becomes the Detail
		// of a 403 problem document, and the renderer prints that Detail. So a
		// desktop user who has never opened a text editor was handed a file
		// path and an imperative verb.
		//
		// WRAPPING THE CAUSE WAS THE SECOND HALF OF THE SAME DEFECT, and it is
		// why a plain rewording would not have been enough. config.Load's own
		// error for an unreadable SYSTEM config interpolates SystemConfigPath()
		// -- a second absolute file path -- so any %w here re-imports from a
		// package this file does not own exactly the thing that was just
		// removed. The cause now goes to the log, where an operator reads it,
		// and the wire gets a fact a user can act on. That is the split
		// httputil.ProblemServerInternal already made and wrote down.
		log.Printf("HOST_EXECUTION_POLICY_UNREADABLE | %v", err)
		return 0, "", &policyUnavailable{
			reason: "RigRun cannot read its own settings, so it does not know which code-execution " +
				"policy applies on this machine",
			remedy: "nothing will run outside a container until RigRun can read its settings again",
		}
	}

	raw := strings.TrimSpace(cfg.Sandbox.HostExecution)
	if raw == "" {
		return DefaultHostExecutionPolicy, "default", nil
	}

	policy, err := ParseHostExecutionPolicy(raw)
	if err != nil {
		// Same surface, same rule. The SETTING is named and the FILE is not,
		// which is the distinction hostpolicy.go already drew for its refusal
		// remedies: naming the policy that refused is information a reader can
		// act on, and naming the file to go and edit is an errand.
		log.Printf("HOST_EXECUTION_POLICY_UNRECOGNISED | %v", err)
		return 0, "", &policyUnavailable{
			reason: "the code-execution policy saved for this machine, sandbox.host_execution=" +
				clampSetting(raw) + ", is not one this build recognises",
			remedy: "the recognised policies are " + strings.Join(HostExecutionPolicyValues(), ", ") +
				"; until this machine names one of them, nothing will run outside a container",
		}
	}
	return policy, "sandbox.host_execution", nil
}

// policyUnavailable is the resolver's refusal, already written for a reader.
//
// It carries a REASON and a REMEDY separately because the caller needs both and
// they are not the same sentence -- and because the code this replaced had ONE
// hardcoded remedy ("sandbox.host_execution does not name a policy this build
// recognises") attached to BOTH failure branches, so a machine whose
// configuration could not be READ AT ALL was told its policy name was
// misspelled. Two causes, one sentence, and the sentence was wrong for one of
// them.
type policyUnavailable struct {
	reason string
	remedy string
}

func (e *policyUnavailable) Error() string { return e.reason }

// clampSetting bounds an operator-supplied value before it is quoted into a
// sentence a user will read.
//
// The value comes from this machine's own configuration rather than from a
// request, so this is hygiene rather than a trust boundary -- but a 4 KB
// "policy name" rendered into a 403 body is still a defect, and the env-var
// branch above already quotes its raw input too.
func clampSetting(raw string) string {
	const max = 32
	if len(raw) > max {
		return strconv.Quote(raw[:max] + "...")
	}
	return strconv.Quote(raw)
}

// AuthorizeHostExecutionForClassification is the gate. A nil return is the only
// authorization any caller anywhere has to run caller-supplied code in a
// process on this machine.
//
// The classification hard stop is checked before the configuration is read, so
// that an unreadable config file can never be the reason a SECRET payload was
// evaluated, and so that a SECRET refusal costs no disk access.
func AuthorizeHostExecutionForClassification(classification string) error {
	if err := ClassificationPermitsExecution(classification); err != nil {
		return err
	}

	if offline.IsOfflineMode() {
		log.Printf("HOST_EXECUTION_REFUSED_AIR_GAPPED | classification=%s",
			NormalizeClassificationForLog(classification))
		return newAirGappedHostExecutionRefusal(classification)
	}

	policy, source, err := ResolveHostExecutionPolicy()
	if err != nil {
		// P0-194. Was "correct the setting, or start Docker so the container
		// sandbox is used instead". The setting genuinely does need correcting
		// on ONE of the branches below -- but "start Docker" is an errand, and
		// it is not even a remedy here: a reachable container engine does not
		// make an unreadable policy readable.
		//
		// P0-440: the remedy now comes FROM the branch that refused, because a
		// single hardcoded sentence here described only one of the two.
		refusal := &ExecutionRefusal{Classification: classification, Reason: err.Error()}
		var unavailable *policyUnavailable
		if errors.As(err, &unavailable) {
			refusal.Remedy = unavailable.remedy
		}
		return refusal
	}

	if err := AuthorizeHostExecution(classification, policy); err != nil {
		return err
	}

	log.Printf("HOST_EXECUTION_AUTHORIZED | classification=%s policy=%s source=%s",
		NormalizeClassificationForLog(classification), policy, source)
	return nil
}

// AuthorizeHostFallback is the only authorization to run code on this machine
// BECAUSE no container was used, and it takes the engine reading that led here.
//
// FINISH.md P0-1500 — THE HALF P0-1340 LEFT STANDING, AND WHY IT IS ENFORCED
// HERE RATHER THAN AT THE BRANCH.
//
// "No container sandbox is available" is a PREMISE. Every rule in this file is
// conditioned on it: HostExecutionUnclassified means "UNCLASSIFIED code may run
// on this machine when there is no container to put it in", and an operator who
// chose it answered a question about ABSENCE. A probe that did not answer has
// not established absence. It has established nothing. Handing that to
// AuthorizeHostExecutionForClassification asks the gate a question whose
// premise is unproven and gets back a confident yes.
//
// That is exactly the failure P0-1340 measured — 15 of 200 fresh probes on a
// healthy engine came back "false", every one a deadline miss — and P0-1340
// fixed only the RECORDING half. The decision half still turned a non-answer
// into host execution, and after the fix it did so more quietly, because
// /health stopped saying `unavailable` and started saying `unknown`.
//
// WHY REFUSE RATHER THAN RUN-AND-DISCLOSE. Both were on the table and the
// choice is not obvious, so it is written down:
//
//   - The two errors are not symmetric. Refusing wrongly costs a retry.
//     Executing wrongly cannot be taken back: the code has already run on the
//     user's filesystem with the user's network.
//   - The refusal is cheap and self-clearing, and that is MEASURED rather than
//     hoped. The probe is 183 ms median; the next attempt re-asks; and the
//     moment the engine answers EITHER WAY the product resumes — reachable
//     gives a container, unreachable gives host execution under the policy
//     exactly as before. The worst case a user can be in is a container engine
//     that is installed and wedged, and the way out of that is to quit it,
//     which makes its named pipe disappear: `docker version` against an absent
//     pipe ANSWERS 10 times out of 10 at 227 ms median / 405 ms max (exit 1).
//     So there is no state a user can get stuck in that their own next action
//     does not clear, and no toggle is needed to escape one. A toggle here
//     would read "run my code on this machine when RigRun cannot tell" — a
//     setting whose only effect is to reinstate the defect.
//   - Disclosure needs a channel that exists BEFORE the code runs. The chat
//     stream has one (codegen.isolation, P0-352); POST /v1/codegen/execute does
//     not — its first byte to the client is the result. A rule that is
//     enforceable on one path and not the other is the convention P0-37 says is
//     not a control.
//   - It is the three-exit-code rule (WAVES.md) in the product rather than in a
//     gate script: 0 ran contained, 1 refused on policy, 2 could not check. 2
//     was being reported as 1's permission slip.
//
// What this does NOT do is invent a new way to say no. EngineUnreachable and
// EngineReachable both fall through to the existing gate unchanged, so the
// classification rules, the policy, and every refusal message above are exactly
// as they were. Only the unmeasured premise is refused.
func AuthorizeHostFallback(classification string, engine EngineStatus) error {
	if engine != EngineUnknown {
		return AuthorizeHostExecutionForClassification(classification)
	}

	// The classification hard stop still comes first, so that a SECRET payload
	// is refused for the reason it is always refused rather than for a
	// transient one — a caller who retries must not be told the answer might
	// change when it cannot.
	if err := ClassificationPermitsExecution(classification); err != nil {
		return err
	}

	log.Printf("HOST_EXECUTION_REFUSED_UNKNOWN_ISOLATION | classification=%s endpoint=%s | "+
		"the container engine did not answer, so whether this code would be isolated is unknown; "+
		"nothing was executed", NormalizeClassificationForLog(classification), ProbeEndpoint())

	// The prose lives in hostpolicy.go with every other refusal this package
	// hands a user, rather than here. Two files were already carrying refusal
	// sentences for the same surface, and one capability with its text in two
	// places is this repository's most-filed defect.
	return newUnknownIsolationRefusal(classification)
}

// AuthorizeHostExecutionInContext is the same gate, reading the marking the
// context carries. This is what tools.Executor calls.
func AuthorizeHostExecutionInContext(ctx context.Context) error {
	return AuthorizeHostExecutionForClassification(ClassificationFromContext(ctx))
}

// NormalizeClassificationForLog keeps an attacker-supplied header out of the
// log verbatim while still recording what was asked for.
func NormalizeClassificationForLog(classification string) string {
	c := strings.ToUpper(strings.TrimSpace(classification))
	if c == "" {
		c = DefaultClassification
	}
	if len(c) > 32 {
		c = c[:32]
	}
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '/', r == '-', r == '_':
			return r
		default:
			return '.'
		}
	}, c)
}
