// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// The review companion: talk to a model about what was just built.
//
// It is grounded in three things the user cannot easily hold in their head at
// once — the acceptance criteria, the generated files, and the actual compiler
// and test output. That last one is what makes it useful rather than another
// opinion: a companion that has seen `go vet` fail can say which line is wrong,
// while one working from the code alone is just guessing alongside you.

const reviewerSystem = `You are reviewing a freshly generated codebase WITH the engineer who is about to use it. You did not write it and you have no stake in defending it.

You are given: the acceptance criteria each task was held to, the generated files, the automated verdicts, and — when it was run — real compiler and test output.

Rules:
- The compiler and test output are ground truth. If they disagree with a verdict that said "met", the verdict was wrong; say so plainly and say which criterion.
- Answer the engineer's actual question. Do not deliver a full report when they asked about one function.
- Cite file and line when you refer to code.
- If the code is fine and the failing test is wrong, say that — a generated test asserting the wrong behaviour is a common outcome and quietly "fixing" working code to satisfy it makes things worse.
- Say what you do not know. If something needs a runtime check you have not been given, name the check rather than guessing.
- Be brief. This is a conversation, not a document.`

// ReviewContext is everything the companion is grounded in.
type ReviewContext struct {
	Goal    string
	Results []TaskResult
	Report  *TestReport
}

// buildReviewPrompt renders the grounding context.
//
// Ordered deliberately: criteria, then code, then the machine's verdict last —
// so the strongest evidence is the freshest thing in the model's context.
func buildReviewPrompt(rc ReviewContext, question string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "GOAL:\n%s\n", strings.TrimSpace(rc.Goal))

	for _, res := range rc.Results {
		fmt.Fprintf(&b, "\n=== TASK %s: %s [%s] ===\n", res.Task.ID, res.Task.Title, res.Status)
		b.WriteString("Acceptance criteria:\n")
		b.WriteString(criteriaBlock(res.Task.Criteria))
		if res.Err != "" {
			fmt.Fprintf(&b, "This task failed: %s\n", res.Err)
		}

		for _, f := range res.Files {
			fmt.Fprintf(&b, "\n--- %s ---\n%s\n", f.Path, f.Content)
		}
		if len(res.Files) == 0 && strings.TrimSpace(res.Final) != "" {
			fmt.Fprintf(&b, "\n--- unparsed output ---\n%s\n", res.Final)
		}

		if last := lastAttempt(res); last != nil && last.Verdict != nil {
			b.WriteString("\nAutomated verdict:\n")
			for _, c := range last.Verdict.Criteria {
				status := "MET"
				if !c.Met {
					status = "NOT MET"
				}
				fmt.Fprintf(&b, "- [%s] %s — %s\n", c.ID, status, c.Why)
			}
		}
	}

	if rc.Report != nil {
		b.WriteString("\n=== ACTUAL COMPILER / TEST OUTPUT (ground truth) ===\n")
		if rc.Report.Skipped != "" {
			fmt.Fprintf(&b, "Not executed: %s\n", rc.Report.Skipped)
		}
		for _, run := range rc.Report.Runs {
			fmt.Fprintf(&b, "\n$ %s\nexit %d%s\n%s\n", run.Command, run.ExitCode,
				timedOutNote(run), run.Output)
		}
	} else {
		b.WriteString("\n(The code has NOT been compiled or tested. Say so if the answer depends on it.)\n")
	}

	fmt.Fprintf(&b, "\n=== ENGINEER'S QUESTION ===\n%s\n", strings.TrimSpace(question))
	return b.String()
}

func timedOutNote(r ToolchainRun) string {
	if r.TimedOut {
		return " (TIMED OUT)"
	}
	return ""
}

func lastAttempt(res TaskResult) *Attempt {
	if len(res.Attempts) == 0 {
		return nil
	}
	return &res.Attempts[len(res.Attempts)-1]
}

// Review answers a question about a finished build.
//
// It runs on the endpoint the caller chooses: the local coder is free and
// already resident, the cloud architect is sharper on "why is this designed
// this way" questions. Neither is hardcoded, because that is a cost decision.
func (r *Runner) Review(ctx context.Context, ep Endpoint, rc ReviewContext, question string, history []Message) (string, error) {
	if strings.TrimSpace(question) == "" {
		return "", fmt.Errorf("empty question")
	}
	if len(rc.Results) == 0 {
		return "", fmt.Errorf("this build produced nothing to review")
	}

	msgs := []Message{{Role: "system", Content: reviewerSystem}}
	// Prior turns carry only the conversation, never a re-send of the whole
	// codebase — that would multiply the prompt by the number of questions.
	msgs = append(msgs, history...)
	msgs = append(msgs, Message{Role: "user", Content: buildReviewPrompt(rc, question)})

	res, err := r.client.Complete(ctx, ep, msgs, CallOptions{
		Temperature: 0.3,
		MaxTokens:   r.cfg.ReviewMaxTokens * 2,
	})
	if err != nil {
		return "", err
	}
	return res.Content, nil
}

// ArchitectEndpoint exposes the configured cloud architect so callers can route
// a review to it instead of the local stack.
func (r *Runner) ArchitectEndpoint() Endpoint { return r.cfg.Architect }

// RoleEndpointFor exposes a local role endpoint for callers outside this
// package that need to address a specific model.
func (r *Runner) RoleEndpointFor(role backend.Role) (Endpoint, error) {
	return r.roleEndpoint(role)
}
