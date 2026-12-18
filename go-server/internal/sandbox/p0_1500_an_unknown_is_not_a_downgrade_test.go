// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

// FINISH.md P0-1500 - A NON-ANSWER WAS STILL ROUTING CODE TO THE USER'S MACHINE.
//
// P0-1340 stopped a probe that could not answer from being RECORDED as a
// refusal, and measured the rate it was happening at: 15 of 200 fresh readings
// on a HEALTHY engine with 14 containers running, every one a deadline miss.
// What it did not change is that the decision accessor still returned `false`
// for a non-answer, and `false` is what sends an execution to the user's own
// filesystem. Its author said so in the same breath:
//
//	"I narrowed the window from ~4% of readings to near zero - I did NOT remove
//	the shape. Worse, I made the remaining case quieter."
//
// Quieter is measurable too: /health used to publish `unavailable` (a wrong
// claim) and now publishes `unknown` (right), which is also what it says on a
// server nobody has asked yet. So the one remaining downgrade left no trace at
// all on the endpoint that exists to report it.
//
// These tests drive the REAL probe. There is no injected fake: DOCKER_HOST is
// pointed at a socket the test owns - this package's idiom since P0-1340 - and
// the owner's daemon is never touched. A listener that accepts and never
// answers is a deterministic no-answer; a closed port is a deterministic
// refusal. Those are the two cases a bool could not tell apart.

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// TestP0_1500_AnEngineThatDoesNotAnswerIsUNKNOWNNotUnavailable is the row.
//
// Before this change the expired-reading branch of IsAvailable returned false
// for a probe that never got an answer, and every caller read that as "there is
// no container engine". There is now a third answer and it is the one a caller
// about to run code receives.
func TestP0_1500_AnEngineThatDoesNotAnswerIsUNKNOWNNotUnavailable(t *testing.T) {
	requireDockerCLI(t)
	t.Setenv("DOCKER_HOST", hangingEngine(t))

	m := newUnpingedManager()
	// Past the horizon, so this is the branch that re-probes synchronously and
	// is the branch handleCodegenExecute reaches.
	m.availMu.Lock()
	m.available = true
	m.availableAt = time.Now().Add(-2 * AvailabilityUnknownAfter)
	m.availMu.Unlock()

	got := m.ContainerEngine()

	if got == EngineUnreachable {
		t.Fatalf("ContainerEngine() = %v for an engine that ACCEPTED THE CONNECTION AND SAID NOTHING.\n"+
			"That is the whole row: a probe we killed at its own deadline is reported as a machine\n"+
			"with no container engine, and the caller that reads it is about to choose between a\n"+
			"container and the user's own filesystem. A timeout is not a refusal (P0-1340), and a\n"+
			"non-answer is not a verdict (P0-1500).", got)
	}
	if got != EngineUnknown {
		t.Fatalf("ContainerEngine() = %v; want %v", got, EngineUnknown)
	}

	// And the reading is still not recorded - P0-1340's half must not regress.
	if _, at := m.Availability(); time.Since(at) < AvailabilityUnknownAfter {
		t.Errorf("the no-answer moved availableAt to %v, so /health will start CLAIMING an isolation "+
			"posture nothing measured", at)
	}

	// The non-answer IS recorded as an EVENT, which is the half P0-1340 left
	// out and the reason the remaining case was silent.
	at, n := m.NoAnswer()
	if at.IsZero() || n == 0 {
		t.Fatalf("NoAnswer() = (%v, %d): the engine did not answer and this server kept no trace of it.\n"+
			"/health then says `unknown`, which is also what it says on a server that has never been\n"+
			"asked - so an engine hanging for an hour and a fresh boot are indistinguishable on the\n"+
			"one endpoint that reports this.", at, n)
	}
	t.Logf("MEASURED: hanging engine -> ContainerEngine()=%v, reading untouched, no-answer count=%d.", got, n)
}

// TestP0_1500_AnUnknownEngineIsRefusedHostExecution is the decision itself.
//
// This is the question the brief put: what does a caller ABOUT TO RUN CODE get
// when the answer is unknown? It gets a refusal, and the refusal is marked
// retryable so the HTTP layer answers 503 rather than 403.
//
// UNCLASSIFIED is deliberately the subject. It is the classification the
// default policy PERMITS on the host, so it is the only one where the unknown
// branch can be told apart from the policy branch: if this passed at CUI and
// failed here, the gate would be refusing for the old reason.
func TestP0_1500_AnUnknownEngineIsRefusedHostExecution(t *testing.T) {
	t.Setenv(HostExecutionEnv, "unclassified")

	if err := AuthorizeHostFallback(DefaultClassification, EngineUnreachable); err != nil {
		t.Fatalf("an engine that ANSWERED and is absent must still authorise UNCLASSIFIED host "+
			"execution - that is the shipped configuration on every machine without Docker, and "+
			"breaking it would replace one defect with a worse one. got: %v", err)
	}

	err := AuthorizeHostFallback(DefaultClassification, EngineUnknown)
	if err == nil {
		t.Fatal("AuthorizeHostFallback authorised host execution on an engine reading that DOES NOT " +
			"EXIST.\n" +
			"`no container sandbox is available` is the premise every rule in hostexec_gate.go is\n" +
			"conditioned on, and an operator who set sandbox.host_execution=unclassified answered a\n" +
			"question about ABSENCE. A probe that timed out has not established absence; it has\n" +
			"established nothing. This is the caller that then runs the user's code on the user's\n" +
			"own machine (P0-1500).")
	}

	var refusal *ExecutionRefusal
	if !errors.As(err, &refusal) {
		t.Fatalf("the refusal is %T, not *ExecutionRefusal, so the HTTP layer cannot tell it apart "+
			"from an internal failure: %v", err, err)
	}
	if !refusal.Retryable {
		t.Errorf("the unknown-isolation refusal is not marked Retryable, so it will be rendered as a " +
			"403 `Code Execution Refused`.\nThat tells a user their code is forbidden when the only " +
			"problem is that this server could not reach its own container engine - and gives a " +
			"client no reason to try again, for a condition that clears in ~183 ms.")
	}
	if refusal.Remedy == "" {
		t.Error("the refusal offers no remedy (P0-440: a refusal offers a control)")
	}
	// The owner's rule: no homework. No other application to go and operate, no
	// file path to hand-edit, no command to type.
	for _, homework := range []string{"config.toml", "docker desktop", "install ", "terminal", "run `"} {
		if strings.Contains(strings.ToLower(refusal.Error()), homework) {
			t.Errorf("the refusal hands the user homework (%q): %s", homework, refusal.Error())
		}
	}
	t.Logf("MEASURED: unknown -> refused, retryable, with a remedy and no homework: %s", refusal.Error())
}

// TestP0_1500_SECRETIsRefusedForTheDURABLEReasonEvenWhenUnknown pins the
// interaction between the two refusals.
//
// A retryable refusal on a SECRET payload would be a lie in the other
// direction: it invites a retry for an answer that can never change. The
// classification hard stop is checked first, so the reason a user is given is
// the one that will still be true tomorrow.
func TestP0_1500_SECRETIsRefusedForTheDURABLEReasonEvenWhenUnknown(t *testing.T) {
	err := AuthorizeHostFallback("SECRET", EngineUnknown)
	if err == nil {
		t.Fatal("SECRET was authorised for host execution")
	}
	var refusal *ExecutionRefusal
	if !errors.As(err, &refusal) {
		t.Fatalf("refusal is %T: %v", err, err)
	}
	if refusal.Retryable {
		t.Errorf("SECRET was refused RETRYABLY because the engine reading was unknown.\n"+
			"That invites a retry for an answer no retry can change, and it buries the reason that\n"+
			"actually applies. got: %s", refusal.Error())
	}
	if !strings.Contains(strings.ToUpper(refusal.Error()), "SECRET") {
		t.Errorf("the refusal does not name the classification that caused it: %s", refusal.Error())
	}
}

// TestP0_1500_TheProbeSaysWHICHENGINEItAsked is the instrument half.
//
// Every packaged run following this project's own isolation doctrine redirects
// USERPROFILE into scratch. The Docker CLI resolves its context from
// $USERPROFILE\.docker\config.json, so a redirected profile silently probes the
// `default` context (npipe:////./pipe/docker_engine) while a real user's launch
// probes `desktop-linux` (npipe:////./pipe/dockerDesktopLinuxEngine). Both
// answer today; they are separate pipes with separate lifecycles.
//
// MEASURED at the time of writing: `docker context show` = desktop-linux under
// the real profile, `default` under a redirected one; 60 fresh probes each,
// both answering 28.5.1, p100 409 ms vs 2,401 ms.
//
// So the product is right and the INSTRUMENT was wrong: our isolation evidence
// was collected against an engine we never named. It is named now.
func TestP0_1500_TheProbeSaysWHICHENGINEItAsked(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
	t.Setenv("DOCKER_CONTEXT", "")

	scratch := t.TempDir()
	t.Setenv("DOCKER_CONFIG", scratch)
	redirected := ProbeEndpoint()
	if !strings.Contains(redirected, "default") {
		t.Errorf("with no readable docker config, ProbeEndpoint() = %q; the CLI falls back to the "+
			"`default` context there, and an endpoint report that does not match what the CLI would "+
			"do is worse than none", redirected)
	}

	// A config naming a context is reported as that context, which is what a
	// real user's profile does.
	if err := os.WriteFile(filepath.Join(scratch, "config.json"),
		[]byte(`{"currentContext":"desktop-linux"}`), 0o600); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if got := ProbeEndpoint(); got != "context=desktop-linux" {
		t.Errorf("ProbeEndpoint() = %q; want context=desktop-linux", got)
	}

	// DOCKER_HOST wins over everything, which is how this package's own tests
	// redirect the engine - so the report has to say that and not a context.
	t.Setenv("DOCKER_HOST", "tcp://127.0.0.1:1")
	if got := ProbeEndpoint(); !strings.Contains(got, "tcp://127.0.0.1:1") {
		t.Errorf("ProbeEndpoint() = %q with DOCKER_HOST set; it must name the endpoint actually "+
			"used, or a test's own redirection is invisible in the evidence it produces", got)
	}
}

// TestP0_1500_NoHostBranchIsTakenOnTheTwoValuedAccessor gates the compromise
// against the thing it assumes (WAVES.md, the P3-361 pattern).
//
// IsAvailable() is KEPT, because merging unreachable and unknown is correct for
// every caller that REFUSES on false - sandboxapi's 503 branches, the
// verification loop that skips, cmd/serve deciding whether to warm a pool. It
// is wrong for any caller that DOWNGRADES on false, and that caller is the
// codegen route. A comment asking nicely is what P0-37 calls a convention, so
// this reads the source instead.
func TestP0_1500_NoHostBranchIsTakenOnTheTwoValuedAccessor(t *testing.T) {
	// The files that own the sandbox-or-host decision. Named explicitly rather
	// than scanned wholesale, because an allowlist of safe IsAvailable callers
	// would have to be maintained and would rot; these two are the ones where
	// `false` means "use the user's machine".
	targets := []string{
		filepath.Join("..", "server", "codegen_handler.go"),
		filepath.Join("..", "server", "codegen_policy.go"),
	}

	call := regexp.MustCompile(`\bIsAvailable\s*\(`)
	var offenders []string
	for _, path := range targets {
		src, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("COULD NOT CHECK (exit 2): %s is unreadable: %v.\nA gate whose input does not "+
				"resolve to something real must say so rather than report a clean.", path, err)
		}
		for i, ln := range strings.Split(string(src), "\n") {
			code := ln
			if idx := strings.Index(code, "//"); idx >= 0 {
				code = code[:idx]
			}
			if call.MatchString(code) {
				offenders = append(offenders, path+":"+itoa(i+1)+": "+strings.TrimSpace(ln))
			}
		}
	}

	if len(offenders) > 0 {
		t.Fatalf("the codegen routes branch on IsAvailable(), which merges `the engine said no` with\n"+
			"`the engine said nothing` - and on this path `false` runs the user's code on the user's\n"+
			"own machine (P0-1500):\n  %s\nUse ContainerEngine() and pass the reading to\n"+
			"authorizeHostFallback.", strings.Join(offenders, "\n  "))
	}
	t.Logf("MEASURED: %d decision files scanned; none branches on the two-valued accessor.", len(targets))
}

// itoa avoids pulling strconv in for one call site in a test file.
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
