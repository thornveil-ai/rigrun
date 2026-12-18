// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"strings"
	"testing"
)

// P0-81. BashTool's description read "Execute shell commands in a secure,
// sandboxed environment." BashExecutor.Execute ran `cmd /C` as the server's own
// user with cmd.Dir == "" on a package-level singleton. There was no sandbox,
// no container and no path confinement; the isolation was a regex denylist.
//
// A description is not decoration. It is what the model is told and, through
// the approval UI, what an OPERATOR reads when deciding whether to let a call
// through. A description that overstates isolation converts a decision that
// would have been "no" into "yes", which makes it worse than saying nothing.
//
// Fixing the two strings would have held until the next tool. These two tests
// walk the real registry, so the rule outlives the strings:
//
//  1. a tool that spawns a process must SAY what contains it, and the zero
//     value stays unknown rather than being read as safe;
//  2. no tool's prose may claim containment its declared Isolation does not
//     back.

// isolationClaims are the words a reader takes as "this is contained".
//
// Deliberately broad, and matched case-insensitively against the whole
// description. A false positive costs one word of rewriting; a false negative
// is the defect this test exists for.
var isolationClaims = []string{
	"sandbox",
	"sandboxed",
	"isolated environment",
	"in isolation",
	"container",
	"containerized",
	"containerised",
	"jailed",
	"chroot",
	"virtual machine",
	"secure environment",
	"secure, sandboxed",
}

// TestEveryHostExecutingToolDeclaresItsIsolation refuses to let a tool that
// runs a process on this machine leave its boundary unstated.
//
// IsolationUnknown is not "probably fine". It is the zero value, which means a
// tool acquires it by nobody thinking about the question — exactly the way
// BuildTest acquired RunsCodeOnHost == false while its own description said it
// executes model-generated code on this machine.
func TestEveryHostExecutingToolDeclaresItsIsolation(t *testing.T) {
	reg := NewRegistry()
	reg.RegisterBuiltins()

	checked := 0
	for _, tool := range reg.All() {
		if !tool.RunsCodeOnHost {
			continue
		}
		checked++
		if tool.Isolation == IsolationUnknown {
			t.Errorf("%s spawns a process on this machine and does not declare an Isolation. "+
				"It therefore reports its boundary as %q. Set Tool.Isolation to what actually "+
				"contains it — IsolationNone if the answer is 'nothing', which is not a failure, "+
				"it is a fact an operator is entitled to before approving.",
				tool.Name, tool.Isolation.String())
		}
	}
	if checked == 0 {
		t.Fatal("no builtin is marked RunsCodeOnHost; this test is asserting nothing")
	}
}

// TestNoToolDescriptionClaimsIsolationItDoesNotHave is the half that would have
// caught the original defect.
//
// The claim is allowed only when Isolation is IsolationContainer, because that
// is the only value in this package that names a real boundary. A tool running
// on the bare host may still DESCRIBE its denylist — see BashTool, which now
// says "input filtering, not isolation" — it simply may not call that a
// sandbox.
func TestNoToolDescriptionClaimsIsolationItDoesNotHave(t *testing.T) {
	reg := NewRegistry()
	reg.RegisterBuiltins()

	for _, tool := range reg.All() {
		if tool.Isolation == IsolationContainer {
			continue
		}
		// Both strings, because the short one is what goes into the LLM tool
		// schema and the long one is what a human reads.
		for label, text := range map[string]string{
			"ShortDescription": tool.ShortDescription,
			"Description":      tool.Description,
		} {
			lower := strings.ToLower(text)
			for _, claim := range isolationClaims {
				idx := strings.Index(lower, claim)
				if idx < 0 {
					continue
				}
				// A denial is not a claim. "Not sandboxed", "no sandbox",
				// "is NOT it" and "not isolation" are the honest spellings and
				// must stay legal, or the only way to pass this test would be
				// to say nothing about isolation at all.
				if isNegatedClaim(lower, idx) {
					continue
				}
				t.Errorf("%s.%s claims %q, but its Isolation is %q. "+
					"Either it runs in the container sandbox (set IsolationContainer) "+
					"or the sentence is false and must be rewritten. There is no third option "+
					"where an operator reads 'sandboxed' about a process on the bare host.",
					tool.Name, label, claim, tool.Isolation.String())
			}
		}
	}
}

// isNegatedClaim reports whether the word at idx is being denied rather than
// asserted. It looks at the 40 bytes in front of it, which is enough for
// "there is no", "not a", "is NOT it" and "rather than".
func isNegatedClaim(lower string, idx int) bool {
	start := idx - 40
	if start < 0 {
		start = 0
	}
	window := lower[start:idx]
	for _, neg := range []string{"no ", "not ", "n't ", "without ", "rather than ", "isn't", "never "} {
		if strings.Contains(window, neg) {
			return true
		}
	}
	return false
}
