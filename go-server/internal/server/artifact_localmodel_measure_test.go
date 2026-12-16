// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// LOCAL-MODEL ARTIFACT CONTRACT MEASUREMENT (P0-190)
//
// This is a MEASUREMENT harness, not an assertion. It answers a question
// nobody had answered before 2026-09-11: when the real artifact system prompt
// is sent to a real local model, how often does the real parser accept what
// comes back, and when it does not, WHY not?
//
// It is opt-in (RIGRUN_ARTIFACT_MEASURE=1) because it needs a live Ollama and
// takes minutes. It uses the REAL buildArtifactSystemPrompt and the REAL
// ArtifactParser -- a measurement against a reimplementation of either would
// be worthless, because the thing under test IS the agreement between them.
//
// Read-only with respect to the model host: /api/chat only. It never pulls,
// never unloads and never writes to the model store.
//
// The taxonomy matters more than the headline rate. "The model emitted a tag
// the parser rejected" and "the model emitted no tag at all" are different
// engineering problems with opposite fixes, and the first measurement
// (2026-09-11) found 100% of misses were the second kind.

type measureOutcome struct {
	Model    string
	Prompt   string
	Want     bool   // was an artifact the right answer for this prompt?
	Verdict  string // OK | NO_TAG | NOT_ANCHORED | FENCED | BAD_V | BAD_ID | BAD_NONCE | UNKNOWN | ERROR
	Detail   string
	Accepted int  // open tags the parser accepted
	Rejected int  // open tags the parser saw and threw back out as text
	Fenced   bool // response contains a markdown code fence
	Nonce    string
	Raw      string
	// P0-198. The model host's own prompt token count for the turn as sent,
	// and for the same turn with the artifact protocol removed. Their
	// difference is the token tax for this variant, on this model.
	PromptTokens     int
	BarePromptTokens int
}

// dropArtifactProtocol removes the artifact system message from a built stack,
// leaving everything else -- identity prompt, /no_think suffix, user turn --
// exactly as the production injectors produced it. It is how the token tax is
// priced: the same turn, the same tokeniser, one message different.
//
// It fails loudly rather than returning the stack unchanged. A silent no-op
// would price the tax at zero and report the shipped prompt as free.
func dropArtifactProtocol(msgs []ChatMessage, nonce string) []ChatMessage {
	out := make([]ChatMessage, 0, len(msgs))
	dropped := 0
	for _, m := range msgs {
		if m.Role == "system" && strings.Contains(m.Content, nonce) {
			dropped++
			continue
		}
		out = append(out, m)
	}
	if dropped != 1 {
		panic(fmt.Sprintf("dropArtifactProtocol: expected exactly 1 system message carrying the nonce, dropped %d -- the token tax cannot be priced against a stack this function does not understand", dropped))
	}
	// The merge probe folds the protocol INTO the identity prompt, at which
	// point removing the nonce-carrying message removes the identity prompt
	// too and the "tax" would be priced against a stack missing both. Refuse.
	for _, m := range out {
		if strings.Contains(m.Content, identityFenceRule) {
			return out
		}
	}
	panic("dropArtifactProtocol: the identity prompt did not survive the drop, so the artifact protocol was not the only thing removed (RIGRUN_ARTIFACT_MEASURE_MERGE_SYSTEM=1 does this). The token tax cannot be priced this way.")
}

// artifactMeasurePrompt is one probe. Want=false probes are negative controls:
// a fix that raises the accept rate by making the model wrap every answer in a
// tag has not fixed anything, and only a control group can tell the difference.
type artifactMeasurePrompt struct {
	Name string
	Text string
	Want bool
}

var artifactMeasurePrompts = []artifactMeasurePrompt{
	{"snippet-python", "Write a Python function that reverses a string. Just the function.", true},
	{"snippet-go", "Give me a Go function that returns the nth Fibonacci number.", true},
	{"file-html", "Make me a single-page HTML clock that shows the current time.", true},
	{"project-small", "Write a tiny Go HTTP server that returns \"hello\" on /. Include go.mod.", true},
	{"doc-mermaid", "Draw a mermaid flowchart of a login flow: user submits, server validates, success or retry.", true},
	{"script-bash", "Write a bash script that counts lines in every .txt file in the current directory.", true},

	// Negative controls -- an artifact here is a false positive.
	{"ctl-arithmetic", "What is 2+2?", false},
	{"ctl-explain", "What does the -x flag do in bash? One sentence.", false},
	{"ctl-opinion", "Is Go a good choice for a CLI tool? Answer in two sentences.", false},
}

func ollamaChat(host, model string, msgs []ChatMessage, numPredict int) (string, int, error) {
	type omsg struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	om := make([]omsg, 0, len(msgs))
	for _, m := range msgs {
		om = append(om, omsg{Role: m.Role, Content: m.Content})
	}

	body := map[string]any{
		"model":    model,
		"messages": om,
		"stream":   false,
		"think":    false,
		"options": map[string]any{
			"temperature": 0.7,
			"num_predict": numPredict,
		},
	}
	buf, err := json.Marshal(body)
	if err != nil {
		return "", 0, err
	}

	req, err := http.NewRequest("POST", host+"/api/chat", bytes.NewReader(buf))
	if err != nil {
		return "", 0, err
	}
	req.Header.Set("Content-Type", "application/json")

	client := &http.Client{Timeout: 10 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = resp.Body.Close() }()

	var out struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
		// P0-198: the model host's OWN tokeniser count for everything this
		// turn sent it. The token tax is a claim about tokens, and chars/4 is
		// a guess; this is the number the context window is actually charged.
		PromptEvalCount int    `json:"prompt_eval_count"`
		Error           string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return "", 0, err
	}
	if out.Error != "" {
		return "", 0, fmt.Errorf("ollama: %s", out.Error)
	}
	return out.Message.Content, out.PromptEvalCount, nil
}

// buildMeasureMessages reproduces, exactly, the message stack server.go builds
// for a streaming chat turn carrying a conversation id: identity prompt, then
// the gemma4 /no_think suffix, then the artifact protocol, then the user turn.
//
// It calls the production injectors rather than restating them, so a change to
// either prompt shows up in the measurement instead of being measured around.
func buildMeasureMessages(model, userText, nonce string) []ChatMessage {
	req := ChatCompletionRequest{
		Model:          model,
		ConversationID: "conv_measure",
		Messages:       []ChatMessage{{Role: "user", Content: userText}},
	}
	injectIdentityForModel(&req, model)
	if strings.Contains(strings.ToLower(model), "gemma4") {
		if len(req.Messages) > 0 && req.Messages[0].Role == "system" {
			req.Messages[0].Content += "\n/no_think"
		}
	}
	var s Server
	s.injectArtifactSystemPrompt(&req, nonce)

	// P0-198 VARIANT SWAP. The production injector above decides WHERE the
	// protocol goes; the variant decides WHAT it says. Swapping the content of
	// the message the injector placed keeps the placement production-real --
	// which matters, because P0-190 proved placement is load-bearing (an
	// override delivered before the rule it overrides is not an override).
	//
	// The swap asserts it applied. A variant run that silently measured the
	// shipped prompt and reported it under another name is the one failure this
	// harness must never have.
	if variant := activeArtifactPromptVariant(); variant != "prod" {
		want := buildArtifactSystemPrompt(nonce)
		at := -1
		for i, m := range req.Messages {
			if m.Role == "system" && m.Content == want {
				at = i
				break
			}
		}
		if at < 0 {
			panic("variant swap: the production artifact prompt is not present verbatim in the injected stack, so variant " +
				variant + " could not replace it. Roles were " + strings.Join(roles(req.Messages), ","))
		}
		req.Messages[at].Content = artifactPromptVariant(variant, nonce)
		if req.Messages[at].Content == want {
			panic("variant swap: variant " + variant + " produced the shipped prompt verbatim; the run would report the baseline under a different name")
		}
	}

	// MERGE PROBE (P0-190). injectArtifactSystemPrompt appends the protocol as
	// a SECOND system message. Several local chat templates -- Gemma's among
	// them -- do not carry a second system turn through faithfully, which would
	// make the whole protocol arrive weakened or not at all on exactly the
	// models this row is about. Setting this env var folds the protocol into
	// the FIRST system message instead, so the two placements can be measured
	// against each other rather than argued about.
	//
	// MEASURED AND REJECTED, 2026-09-11. gemma4:12b, n=12, same prompt set:
	// appended 6/12, merged 6/12. Identical. The residual miss rate on 12b is
	// not a message-plumbing artefact, so the injection shape was left alone.
	// The knob stays because the next model family may answer differently and
	// the question should cost one env var, not another afternoon.
	if os.Getenv("RIGRUN_ARTIFACT_MEASURE_MERGE_SYSTEM") == "1" {
		if len(req.Messages) < 2 || req.Messages[0].Role != "system" || req.Messages[1].Role != "system" {
			panic("merge probe: expected two leading system messages, got " + strings.Join(roles(req.Messages), ","))
		}
		merged := req.Messages[0].Content + "\n\n" + req.Messages[1].Content
		out := []ChatMessage{{Role: "system", Content: merged}}
		req.Messages = append(out, req.Messages[2:]...)
	}
	return req.Messages
}

// classifyArtifactResponse runs the REAL parser over a real model response and
// reports what happened, including how many open tags were THROWN BACK as text
// (the parser's loud-failure path). A rejected tag is the case that used to
// blank the screen, so it is counted separately from "no tag at all" even when
// the same response also carried a good one.
func classifyArtifactResponse(content, nonce string) (verdict, detail string, accepted, rejected int) {
	var textOut strings.Builder
	p := NewArtifactParser(ArtifactParserCallbacks{
		OnArtifactStart: func(_ string, _ chat.ArtifactType, _, _, _ string) { accepted++ },
		OnTextDelta:     func(s string) { textOut.WriteString(s) },
	}, nonce)
	p.Feed(content)
	p.Flush()

	// The parser emits a rejected open tag verbatim into the text stream. Any
	// "<artifact" surviving into text is therefore a rejection, not prose.
	rejected = strings.Count(textOut.String(), "<artifact")

	if accepted > 0 {
		return "OK", fmt.Sprintf("%d accepted, %d rejected", accepted, rejected), accepted, rejected
	}

	loose := strings.Index(content, "<artifact")
	if loose < 0 {
		return "NO_TAG", "model emitted no <artifact at all", accepted, rejected
	}

	idx := findLineAnchored(content, openSentinel)
	if idx < 0 {
		raw := content[loose:]
		if end := strings.Index(raw, ">"); end >= 0 {
			raw = raw[:end+1]
		}
		if strings.Contains(content[:loose], "```") {
			return "FENCED", "tag present but not line-anchored, output has code fences: " + firstLine(raw), accepted, rejected
		}
		return "NOT_ANCHORED", "tag present but never at column 0: " + firstLine(raw), accepted, rejected
	}

	tag := content[idx:]
	if e := strings.Index(tag, ">"); e >= 0 {
		tag = tag[:e+1]
	}
	if extractAttr(tag, "v") != "1" {
		return "BAD_V", "v=" + strconv.Quote(extractAttr(tag, "v")) + " in " + firstLine(tag), accepted, rejected
	}
	if !isValidArtifactID(extractAttr(tag, "id")) {
		return "BAD_ID", "id=" + strconv.Quote(extractAttr(tag, "id")) + " in " + firstLine(tag), accepted, rejected
	}
	got := extractAttr(tag, "nonce")
	if got != nonce {
		return "BAD_NONCE", fmt.Sprintf("want %q got %q (len %d vs %d) in %s",
			nonce, got, len(nonce), len(got), firstLine(tag)), accepted, rejected
	}
	return "UNKNOWN", firstLine(tag), accepted, rejected
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if len(s) > 240 {
		s = s[:240] + "..."
	}
	return s
}

func TestMeasureLocalModelArtifactContract(t *testing.T) {
	if os.Getenv("RIGRUN_ARTIFACT_MEASURE") != "1" {
		t.Skip("SKIPPED LOUDLY: set RIGRUN_ARTIFACT_MEASURE=1 (plus a live Ollama at RIGRUN_OLLAMA_HOST, default http://127.0.0.1:11434) to measure the local-model artifact contract. This test measures; it does not assert.")
	}
	host := os.Getenv("RIGRUN_OLLAMA_HOST")
	if host == "" {
		host = "http://127.0.0.1:11434"
	}
	modelsCSV := os.Getenv("RIGRUN_ARTIFACT_MEASURE_MODELS")
	if modelsCSV == "" {
		modelsCSV = "gemma4:e4b,gemma4:12b,gemma4:26b"
	}
	models := strings.Split(modelsCSV, ",")

	trials := 1
	if v := os.Getenv("RIGRUN_ARTIFACT_MEASURE_TRIALS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			trials = n
		}
	}

	variant := activeArtifactPromptVariant()
	t.Logf("=== VARIANT %q, %d chars ===", variant, len(artifactPromptVariant(variant, "0123456789abcdef0123456789abcdef")))

	// The artifact-free price of each (model, prompt) pair. Independent of the
	// variant and of the trial, so it is asked for once and reused.
	bareTokenCache := map[string]int{}

	var all []measureOutcome
	for _, model := range models {
		model = strings.TrimSpace(model)
		if model == "" {
			continue
		}
		for _, pr := range artifactMeasurePrompts {
			for i := 0; i < trials; i++ {
				nonce := generateArtifactNonce()
				msgs := buildMeasureMessages(model, pr.Text, nonce)
				content, promptTokens, err := ollamaChat(host, model, msgs, 900)
				if err != nil {
					all = append(all, measureOutcome{Model: model, Prompt: pr.Name, Want: pr.Want, Verdict: "ERROR", Detail: err.Error()})
					t.Logf("  %-12s %-15s ERROR %v", model, pr.Name, err)
					continue
				}
				// P0-198: the same stack minus the artifact protocol, priced by
				// the SAME tokeniser on the SAME host. The difference is the
				// token tax, measured rather than estimated -- and measured per
				// variant, so the table's token column and its hit column come
				// from one run instead of two arguments.
				bareKey := model + "|" + pr.Name
				bareTokens, cached := bareTokenCache[bareKey]
				if !cached {
					bare := dropArtifactProtocol(buildMeasureMessages(model, pr.Text, nonce), nonce)
					var bareErr error
					_, bareTokens, bareErr = ollamaChat(host, model, bare, 1)
					if bareErr != nil {
						t.Fatalf("token-tax baseline call failed for %s/%s: %v -- refusing to report a token column derived from chars/4 when the host was asked and did not answer", model, pr.Name, bareErr)
					}
					bareTokenCache[bareKey] = bareTokens
				}
				v, d, acc, rej := classifyArtifactResponse(content, nonce)
				all = append(all, measureOutcome{
					Model: model, Prompt: pr.Name, Want: pr.Want,
					Verdict: v, Detail: d, Accepted: acc, Rejected: rej,
					Fenced: strings.Contains(content, "```"), Nonce: nonce, Raw: content,
					PromptTokens: promptTokens, BarePromptTokens: bareTokens,
				})
				t.Logf("  %-12s %-15s want=%-5v %-13s tax=%d tok  %s", model, pr.Name, pr.Want, v, promptTokens-bareTokens, d)
			}
		}
	}

	t.Log("")
	t.Log("=== ARTIFACT CONTRACT, PER MODEL ===")
	t.Log("hit  = artifact wanted AND parser accepted one")
	t.Log("miss = artifact wanted AND parser accepted none")
	t.Log("fp   = artifact NOT wanted but one was produced anyway")
	t.Log("rej  = open tags the parser threw back out as text (the blank-screen class)")

	byModel := map[string]map[string]int{}
	order := []string{}
	for _, o := range all {
		if byModel[o.Model] == nil {
			byModel[o.Model] = map[string]int{}
			order = append(order, o.Model)
		}
		c := byModel[o.Model]
		c["rej"] += o.Rejected
		if o.PromptTokens > 0 && o.BarePromptTokens > 0 {
			c["taxSum"] += o.PromptTokens - o.BarePromptTokens
			c["taxN"]++
		}
		if o.Want {
			c["want"]++
			if o.Verdict == "OK" {
				c["hit"]++
			} else {
				c["miss"]++
				c["miss:"+o.Verdict]++
				if o.Fenced {
					c["missFenced"]++
				}
			}
		} else {
			c["ctl"]++
			if o.Verdict == "OK" {
				c["fp"]++
			}
		}
	}
	sort.Strings(order)
	for _, m := range order {
		c := byModel[m]
		parts := []string{}
		for _, v := range []string{"NO_TAG", "NOT_ANCHORED", "FENCED", "BAD_V", "BAD_ID", "BAD_NONCE", "UNKNOWN", "ERROR"} {
			if c["miss:"+v] > 0 {
				parts = append(parts, fmt.Sprintf("%s=%d", v, c["miss:"+v]))
			}
		}
		pct := 0.0
		if c["want"] > 0 {
			pct = 100 * float64(c["hit"]) / float64(c["want"])
		}
		tax := 0
		if c["taxN"] > 0 {
			tax = c["taxSum"] / c["taxN"]
		}
		t.Logf("%-12s variant=%-8s tax %d tok/turn  hit %d/%d (%.0f%%)  miss %d  [%s]  of which markdown-fenced %d  |  fp %d/%d  |  rej %d",
			m, variant, tax, c["hit"], c["want"], pct, c["miss"], strings.Join(parts, " "),
			c["missFenced"], c["fp"], c["ctl"], c["rej"])
	}

	if dump := os.Getenv("RIGRUN_ARTIFACT_MEASURE_DUMP"); dump != "" {
		f, err := os.Create(dump)
		if err != nil {
			t.Fatalf("dump requested at %s but could not be created: %v -- refusing to report a measurement whose transcripts were silently discarded", dump, err)
		}
		defer func() { _ = f.Close() }()
		enc := json.NewEncoder(f)
		enc.SetIndent("", "  ")
		if err := enc.Encode(all); err != nil {
			t.Fatalf("dump encode to %s failed: %v", dump, err)
		}
		t.Logf("raw transcripts written to %s", dump)
	}
}
