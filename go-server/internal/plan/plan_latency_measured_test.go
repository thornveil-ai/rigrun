// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package plan

import (
	"context"
	"os"
	"sort"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// P0-240 — HOW LONG DOES CODE MODE PLANNING ACTUALLY TAKE?
//
// The ledger row named a trade-off ("30 s and 60 s are both wrong for local
// models, but raising them hides that planning is ~26 s at best") and asked for
// a measurement rather than a guess. This file is that measurement, plus the
// figures it produced, so the number chosen in CodeModePlanningBudget can be
// re-derived instead of trusted.
//
// MEASURED 2026-09-13 on the development box (RTX PRO 6000 Blackwell, Ollama
// 11434), driving the REAL planner prompt through the REAL plan.Generator —
// not a stub, not a raw completion — with the model already resident:
//
//	gemma4:e4b     17.1 s   plan produced, 4 steps
//	gemma4:12b     68.8 s   FAILED: parse plan: unexpected end of JSON input
//	gemma4:26b     91.0 s   plan produced, 5 steps
//
// P0-1580 — THIS INSTRUMENT WAS NOT SENDING WHAT THE PRODUCT SENDS, AND THAT
// IS WHY THE DIAGNOSIS ABOVE STOPPED ONE STEP SHORT.
//
// The old ollamaPlanClient hand-built its own /api/chat body and set no `think`
// field, while production goes through llm.Client.Chat, which set `think:true`
// for every gemma4. It also advertised a hand-written 8-tool vocabulary where
// production reads 9 tools off the registry. So the figures above describe a
// request the product does not make, on a machine most users do not have. The
// client below now calls llm.Client.Chat itself and the tools come off
// tools.NewRegistry(), so the instrument cannot drift from the product again.
//
// RE-MEASURED 2026-09-19 on the owner's box (Radeon RX 9070 XT 16 GB, Ryzen 9
// 9950X, Ollama 0.34), same real prompt (437 prompt tokens), three runs each:
//
//	                     think:true (as shipped)        think:false (the fix)
//	gemma4:e4b    5.0-9.6 s,  470-655 tok, 5/5 OK    — 863-1,391 tok on a hard task
//	gemma4:12b   72.5-280.5 s, 3,659 tok, 0/3 OK     11.1-45.4 s,   240-255 tok, 2/2 OK
//	gemma4:26b       148.3 s, 2,506 tok, 1/1 OK      10.1-11.3 s,   227-232 tok, 2/2 OK
//
// What those numbers say, and the second point is where the 2026-09-13 reading
// was right about the class and wrong about the remedy:
//
//   - No installed model plans inside the desktop's old 30 s fetch timeout, and
//     the best one does not plan inside the server's old 60 s budget either. The
//     two budgets disagreed with each other AND with reality.
//   - gemma4:12b is not too SLOW — that part was correct, and gemma4:26b taking
//     22 s longer while succeeding was the right clue. What it does is spend
//     EVERY token it has on thinking: 3,659 generated tokens in all three runs,
//     done_reason "length", content empty. 437 prompt + 3,659 = 4,096, Ollama's
//     default context. It is not truncated JSON; it is no JSON at all, and it is
//     deterministic rather than machine-dependent. The remedy is not a bigger
//     budget, it is not asking for thinking nobody reads (llm.Client.Chat).
//   - Planning latency is a property of the MODEL, so the honest product answer
//     is a budget wide enough for a model that works, an error that names the
//     model when it is exceeded, and an elapsed time in the log on every run.
//   - With thinking off, every installed model plans in 45 s or less warm, so
//     the 180 s budget has real headroom rather than being a number chosen to
//     accommodate waste. COLD is a separate cost this instrument now reports:
//     model load was measured at 4.9-43.4 s depending on size and on whether
//     another model had to be evicted first.
//
// This test does not run by default: it needs a live Ollama and takes ~3
// minutes. Re-derive with:
//
//	RIGRUN_MEASURE_PLAN_LATENCY=1 go test ./internal/plan/ \
//	    -run TestMeasurePlanLatency -count=1 -v -timeout 45m
//
// It is a MEASUREMENT, not a gate: it never fails on a slow model, because a
// number that makes CI red when a machine is busy teaches people to ignore it.

// ollamaPlanClient reaches a real local model through the SAME call the product
// uses. P0-1580: it used to hand-build its own request body, which is how it
// came to measure a request with no `think` field while production sent
// `think:true` — the one field that decided the outcome.
//
// It also keeps the last response's counters, because the decomposition is the
// finding: wall time alone cannot tell "the model is slow" from "the model
// spent its whole context window on reasoning and never answered".
type ollamaPlanClient struct {
	model string
	last  *llm.ChatResponse
}

func (c *ollamaPlanClient) GenerateCompletion(ctx context.Context, prompt string) (string, error) {
	client := llm.NewClientWithConfig(&llm.ClientConfig{Timeout: 15 * time.Minute})
	resp, err := client.Chat(ctx, c.model, []llm.Message{{Role: "user", Content: prompt}})
	if err != nil {
		return "", err
	}
	c.last = resp
	return resp.Message.Content, nil
}

// planToolSpecsFromRegistry is the vocabulary production advertises, read off
// the same registry Code Mode dispatches against (mirrors server.planToolSpecs,
// which is unexported). A hand-written list makes the prompt a different length
// from the real one, and prompt length is one of the things being measured.
func planToolSpecsFromRegistry() []ToolSpec {
	all := tools.NewRegistry().All()
	specs := make([]ToolSpec, 0, len(all))
	for _, t := range all {
		if t == nil {
			continue
		}
		specs = append(specs, ToolSpec{Name: t.Name, Description: t.Description})
	}
	sort.Slice(specs, func(i, j int) bool { return specs[i].Name < specs[j].Name })
	return specs
}

func TestMeasurePlanLatency(t *testing.T) {
	if os.Getenv("RIGRUN_MEASURE_PLAN_LATENCY") != "1" {
		t.Skip("measurement, not a gate: set RIGRUN_MEASURE_PLAN_LATENCY=1 with a live Ollama")
	}

	// The vocabulary Code Mode actually advertises, read off the registry the
	// runner dispatches against, so the prompt length matches production.
	specs := planToolSpecsFromRegistry()
	const task = "Add a unit test for the retry helper and run the test suite"

	models := []string{"gemma4:e4b", "gemma4:12b", "gemma4:26b"}
	if env := os.Getenv("RIGRUN_PLAN_LATENCY_MODELS"); env != "" {
		models = splitCommaList(env)
	}

	for _, m := range models {
		c := &ollamaPlanClient{model: m}
		g := NewGenerator(c, WithAvailableTools(specs))
		start := time.Now()
		p, err := g.Generate(context.Background(), task)
		elapsed := time.Since(start)

		// The decomposition, not just the wall clock. P0-1580: "12b takes 68.8 s
		// and fails" and "12b generates 3,659 tokens of reasoning, stops for
		// done_reason=length and emits no answer" are the same wall time and
		// different defects, and only the second one names a fix.
		detail := "backend gave no counters"
		if r := c.last; r != nil {
			detail = logPlanCounters(r)
		}

		if err != nil {
			t.Logf("PLAN LATENCY | model=%-12s elapsed=%6.1fs result=FAILED %s err=%v",
				m, elapsed.Seconds(), detail, err)
			continue
		}
		t.Logf("PLAN LATENCY | model=%-12s elapsed=%6.1fs result=OK steps=%d %s",
			m, elapsed.Seconds(), len(p.Steps), detail)
	}
}

// logPlanCounters renders one response's timing breakdown. done_reason is the
// load-bearing field: "length" with an empty answer means the context window
// ran out, which no timeout value can fix.
func logPlanCounters(r *llm.ChatResponse) string {
	return "load=" + durMS(r.LoadDuration) +
		" prompt_tok=" + itoa(r.PromptEvalCount) +
		" prompt=" + durMS(r.PromptEvalDuration) +
		" gen_tok=" + itoa(r.EvalCount) +
		" gen=" + durMS(r.EvalDuration) +
		" think_chars=" + itoa(len(r.Message.Thinking)) +
		" content_chars=" + itoa(len(r.Message.Content)) +
		" done_reason=" + r.DoneReason
}

func durMS(ns int64) string {
	return itoa(int(ns/1e6)) + "ms"
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	if neg {
		return "-" + string(b)
	}
	return string(b)
}

func splitCommaList(s string) []string {
	var out []string
	cur := ""
	for _, r := range s {
		if r == ',' {
			if cur != "" {
				out = append(out, cur)
			}
			cur = ""
			continue
		}
		cur += string(r)
	}
	if cur != "" {
		out = append(out, cur)
	}
	return out
}
