// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"strings"
	"sync"
	"testing"
)

// P0-80, grouped item. THE DENYLIST WAS A RACED SLICE HEADER.
//
// BashTool.Executor is a single package-level &BashExecutor{} — one value for
// the whole process, reached by the agentic loop, Code Mode, the TUI and
// POST /v1/tools/Bash/execute alike. Its Execute began:
//
//	if len(e.BlockedCommands) == 0 { e.BlockedCommands = DefaultBlockedCommands }
//	if len(e.BlockedPatterns) == 0 { e.BlockedPatterns = DefaultBlockedPatterns }
//
// and validateCommand, further down the same call, ranged over both. No mutex.
// Two concurrent calls therefore wrote and read an unsynchronised slice header
// on a shared value, and that slice header is the SECURITY DENYLIST. A reader
// racing the writer can observe a header whose length has been published and
// whose data pointer has not.
//
// The fix removed the write rather than adding a lock: the defaults are
// constants, so there was never state worth sharing. Nothing assigns to the
// receiver now, which is a stronger property than "the assignments are
// serialised" — it cannot be reintroduced by someone adding a third field.
//
// Run with -race for the sharp version; the assertions below hold either way.

// TestSharedBashExecutorDoesNotRaceItsDenylist drives the ACTUAL shared value,
// not a fresh one.
//
// A test constructing its own &BashExecutor{} would exercise a value no two
// goroutines share and would have passed the whole time. BashTool.Executor is
// the object the product uses.
func TestSharedBashExecutorDoesNotRaceItsDenylist(t *testing.T) {
	exec, ok := BashTool.Executor.(*BashExecutor)
	if !ok {
		t.Fatalf("BashTool.Executor is %T, not *BashExecutor; this test is asserting nothing",
			BashTool.Executor)
	}

	// A command the denylist must refuse. If a racing goroutine ever sees an
	// empty or half-written denylist, this stops being refused.
	const forbidden = "rm -rf /"

	const goroutines = 16
	const iterations = 40

	var wg sync.WaitGroup
	escaped := make(chan string, goroutines*iterations)

	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < iterations; j++ {
				res, err := exec.Execute(context.Background(), map[string]interface{}{
					"command": forbidden,
				})
				if err != nil {
					escaped <- "Execute returned err: " + err.Error()
					continue
				}
				if res.Success {
					escaped <- "the denylist let it through: " + res.Output
					continue
				}
				// Refused, but by WHICH check? A refusal for the wrong reason
				// (empty command, timeout) would mask a denylist that had gone
				// empty under the race.
				if !strings.Contains(res.Error, "blocked") &&
					!strings.Contains(res.Error, "dangerous") {
					escaped <- "refused for the wrong reason: " + res.Error
				}
			}
		}()
	}
	wg.Wait()
	close(escaped)

	var problems []string
	for msg := range escaped {
		problems = append(problems, msg)
	}
	if len(problems) > 0 {
		t.Fatalf("%d of %d concurrent calls did not get a clean denylist refusal for %q.\n"+
			"first few: %s", len(problems), goroutines*iterations, forbidden,
			strings.Join(problems[:min(len(problems), 5)], " | "))
	}
}

// TestSharedExecutorsAreNotMutatedByExecution states the property directly.
//
// The race test above can only fail probabilistically. This one is
// deterministic: after a call, the shared value must be byte-for-byte what it
// was before. A zero-valued field that stays zero is what makes the value safe
// to share without a lock.
func TestSharedExecutorsAreNotMutatedByExecution(t *testing.T) {
	bash, ok := BashTool.Executor.(*BashExecutor)
	if !ok {
		t.Fatalf("BashTool.Executor is %T", BashTool.Executor)
	}
	before := *bash
	_, _ = bash.Execute(context.Background(), map[string]interface{}{"command": "rm -rf /"})
	after := *bash

	if len(after.BlockedCommands) != len(before.BlockedCommands) {
		t.Errorf("BashExecutor.BlockedCommands was written by Execute (%d -> %d entries). "+
			"This value is shared by every caller in the process; writing it from Execute is a "+
			"data race on the denylist. Resolve defaults into locals instead.",
			len(before.BlockedCommands), len(after.BlockedCommands))
	}
	if len(after.BlockedPatterns) != len(before.BlockedPatterns) {
		t.Errorf("BashExecutor.BlockedPatterns was written by Execute (%d -> %d entries)",
			len(before.BlockedPatterns), len(after.BlockedPatterns))
	}
	if after.DefaultTimeout != before.DefaultTimeout || after.MaxTimeout != before.MaxTimeout ||
		after.MaxOutputSize != before.MaxOutputSize {
		t.Errorf("BashExecutor's limits were written by Execute: %+v -> %+v", before, after)
	}

	ci, ok := CodeInterpreterTool.Executor.(*CodeInterpreterExecutor)
	if !ok {
		t.Fatalf("CodeInterpreterTool.Executor is %T", CodeInterpreterTool.Executor)
	}
	ciBefore := *ci
	// Refused by validateCode long before anything is spawned, which is all
	// this assertion needs: the default-filling used to happen first.
	_, _ = ci.Execute(context.Background(), map[string]interface{}{
		"code": "import socket",
	})
	ciAfter := *ci

	if ciAfter.DefaultTimeout != ciBefore.DefaultTimeout ||
		ciAfter.MaxTimeout != ciBefore.MaxTimeout ||
		ciAfter.MaxOutputFileSize != ciBefore.MaxOutputFileSize ||
		ciAfter.MaxOutputFiles != ciBefore.MaxOutputFiles ||
		ciAfter.MaxStdoutSize != ciBefore.MaxStdoutSize {
		t.Errorf("CodeInterpreterExecutor's resource limits were written by Execute on the "+
			"shared singleton: %+v -> %+v", ciBefore, ciAfter)
	}
}
