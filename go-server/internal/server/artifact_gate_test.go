// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"fmt"
	"log"
	"strings"
	"testing"
)

// FINISH.md P0-198 — THE GATE'S RECALL IS THE ONLY NUMBER THAT CAN SINK IT
//
// Narrowing the injection trades tokens for the risk of withholding the
// protocol from a turn that wanted it. P0-190 measured 0/18 false positives
// and a 53% -> 75% hit rate bought by telling the model WHEN; a gate that
// misses gives that back and more, because a withheld protocol is not a
// degraded artifact, it is no artifact.
//
// So the corpus below is labelled in BOTH directions and the two labels are
// not treated alike:
//
//   want=true  a MISS is a capability loss. Required recall: 100%.
//   want=false a fire is 1000 wasted tokens. Reported, never required.
//
// A gate that fired on everything would pass the first and fail to save
// anything; a gate tuned on the second would start losing artifacts. Both
// numbers are asserted so neither can be optimised in silence.

type gateCase struct {
	Text string
	Want bool
	Note string
}

// artifactGateCorpus is the labelled corpus. Every want=true entry is a turn
// on which a markdown fence instead of an artifact would be the P0-190 defect;
// every want=false entry is a turn on which an artifact panel would be noise.
//
// The want=true half deliberately includes the six probes the LOCAL-MODEL
// measurement uses (artifactMeasurePrompts), so the gate and the model
// measurement are answering questions about the same requests.
var artifactGateCorpus = []gateCase{
	// ---- the six from the local-model measurement -----------------------
	{"Write a Python function that reverses a string. Just the function.", true, "measure: snippet-python"},
	{"Give me a Go function that returns the nth Fibonacci number.", true, "measure: snippet-go"},
	{"Make me a single-page HTML clock that shows the current time.", true, "measure: file-html"},
	{"Write a tiny Go HTTP server that returns \"hello\" on /. Include go.mod.", true, "measure: project-small"},
	{"Draw a mermaid flowchart of a login flow: user submits, server validates, success or retry.", true, "measure: doc-mermaid"},
	{"Write a bash script that counts lines in every .txt file in the current directory.", true, "measure: script-bash"},

	// ---- things a person would keep, run, save or copy out whole --------
	{"can you build me a todo app", true, "verb + noun"},
	{"i need a dockerfile for this", true, "noun"},
	{"generate a react component for a login form", true, "verb + language + noun"},
	{"sql query to find duplicate emails", true, "language + noun"},
	{"regex that matches an ipv4 address", true, "noun"},
	{"refactor this to use a context manager", true, "verb"},
	{"port it to rust", true, "verb + language"},
	{"add error handling", true, "bare verb, and it is a real request"},
	{"convert this yaml to json", true, "verb + two languages"},
	{"an svg of a house", true, "language, no verb"},
	{"write me a cover letter for a software job", true, "document artifact, not code"},
	{"draft the readme", true, "verb + noun"},
	{"unit tests for the parser please", true, "phrase + noun"},
	{"show me the config for nginx", true, "verb + noun"},
	{"i want a script that renames files by date", true, "noun"},
	{"fix src/app.py, it crashes on empty input", true, "extension"},
	{"```\nfor i in range(10): print(i)\n```\nmake this faster", true, "pasted code"},
	{"here is my code:\n```go\nfunc main(){}\n```\nwhat is wrong with it", true, "pasted code, question form"},
	{"a sequence diagram of the checkout flow", true, "noun"},
	{"terraform for an s3 bucket", true, "language"},
	{"turn this into a class", true, "verb + noun"},
	{"can you make the same thing but in typescript", true, "verb + language"},
	{"a minimal example of websockets in node", true, "phrase"},
	{"tailwind layout with a sidebar and a header", true, "language + noun"},
	{"write a memo to the team about the outage", true, "document artifact"},

	// ---- turns on which an artifact panel would be noise ----------------
	{"What is 2+2?", false, "measure control: ctl-arithmetic"},
	{"What does the -x flag do in bash? One sentence.", false, "measure control: ctl-explain — 'bash' fires, accepted"},
	{"Is Go a good choice for a CLI tool? Answer in two sentences.", false, "measure control: ctl-opinion — 'go'/'cli' fire, accepted"},
	{"hi", false, "greeting"},
	{"thanks, that worked", false, "acknowledgement"},
	{"who won the world cup in 1998", false, "general knowledge"},
	{"what time is it in tokyo", false, "general knowledge"},
	{"explain the difference between tcp and udp", false, "explanation, no production"},
	{"why did the roman empire fall", false, "history"},
	{"summarise the last three messages", false, "meta"},
	{"what did i ask you two turns ago", false, "meta"},
	{"is it going to rain tomorrow", false, "small talk"},
	{"tell me a joke", false, "small talk"},
	{"how are you", false, "small talk"},
	{"what model are you running on", false, "about the app"},
	{"can you see images", false, "about the app"},
	{"nope", false, "one word"},
	{"that is not what i meant", false, "correction with no request"},
	{"go on", false, "continuation"},
	{"in your own words, why does that happen", false, "explanation"},
	{"stop", false, "control"},
	{"what are the health benefits of walking", false, "general knowledge"},
	{"recommend a book about the cold war", false, "recommendation"},
	{"who is the ceo of anthropic", false, "general knowledge"},
	{"define entropy", false, "definition"},
}

// TestArtifactGateNeverMissesAWantedTurn is the assertion the whole narrowing
// rests on. A miss here is not a token regression, it is a capability loss.
func TestArtifactGateNeverMissesAWantedTurn(t *testing.T) {
	t.Parallel()

	var missed []string
	wanted := 0
	for _, c := range artifactGateCorpus {
		if !c.Want {
			continue
		}
		wanted++
		got, reason := artifactTurnWantsProtocol(
			[]ChatMessage{{Role: "user", Content: c.Text}}, false,
		)
		if !got {
			missed = append(missed, fmt.Sprintf("%q (%s) -> %s", c.Text, c.Note, reason))
		}
	}
	if wanted < 30 {
		t.Fatalf("the wanted half of the corpus is %d entries; a recall claim from a corpus this small is not a measurement", wanted)
	}
	if len(missed) > 0 {
		t.Errorf("the gate withheld the artifact protocol from %d/%d turns that wanted it. Each of these now gets a markdown fence where the user asked for a file — the exact defect P0-190 closed, reintroduced to save 1000 tokens:\n  %s",
			len(missed), wanted, strings.Join(missed, "\n  "))
	}
	t.Logf("recall %d/%d (%.0f%%)", wanted-len(missed), wanted, 100*float64(wanted-len(missed))/float64(wanted))
}

// TestArtifactGateActuallyNarrowsSomething is the other half, and it exists
// because the first test alone is passed trivially by `return true`.
//
// It states a FLOOR on the saving, not a ceiling on the firing: the gate is
// built for recall and its precision is whatever is left over. But a gate that
// skipped nothing would be 250 lines of dead weight that reads as an
// optimisation, so the floor has to be asserted somewhere.
func TestArtifactGateActuallyNarrowsSomething(t *testing.T) {
	t.Parallel()

	fired, unwanted := 0, 0
	var firedOn []string
	for _, c := range artifactGateCorpus {
		if c.Want {
			continue
		}
		unwanted++
		got, reason := artifactTurnWantsProtocol(
			[]ChatMessage{{Role: "user", Content: c.Text}}, false,
		)
		if got {
			fired++
			firedOn = append(firedOn, fmt.Sprintf("%q -> %s", c.Text, reason))
		}
	}
	skipped := unwanted - fired
	t.Logf("on %d turns that did not want an artifact the gate skipped %d and fired on %d (%.0f%% saved, %d tokens each)",
		unwanted, skipped, fired, 100*float64(skipped)/float64(unwanted), 1003)
	for _, f := range firedOn {
		t.Logf("  fired anyway: %s", f)
	}

	// The floor. Set well under the measured rate so ordinary corpus edits do
	// not move it, and high enough that `return true` fails here.
	if skipped*2 < unwanted {
		t.Errorf("the gate skipped only %d of %d turns that wanted no artifact. A narrowing that narrows nothing is 1003 tokens/turn of unchanged cost plus a new way to lose an artifact — revert it rather than ship it.",
			skipped, unwanted)
	}
}

// TestArtifactGateAlwaysFiresOnAConversationWithArtifacts holds the revision
// case, which no lexical rule can reach.
func TestArtifactGateAlwaysFiresOnAConversationWithArtifacts(t *testing.T) {
	t.Parallel()

	// Every one of these is an artifact turn and none of them says so.
	for _, follow := range []string{
		"make it blue", "a bit shorter", "now the same for windows",
		"undo that", "again but simpler", "no, the other one", "yes",
	} {
		msgs := []ChatMessage{{Role: "user", Content: follow}}

		if got, reason := artifactTurnWantsProtocol(msgs, true); !got {
			t.Errorf("%q in a conversation that ALREADY has artifacts was gated out (%s). A revision turn carries no lexical signal; the existing artifacts are the whole signal, and dropping the protocol here means the next version of the user's file arrives as a markdown fence.",
				follow, reason)
		}
	}
}

// TestArtifactGateReadsTheLastUserTurn guards the one structural mistake this
// shape invites: reading the wrong message.
func TestArtifactGateReadsTheLastUserTurn(t *testing.T) {
	t.Parallel()

	// The signal is in the FIRST user turn; the last one is small talk. The
	// gate must answer about the turn being asked, not the conversation's
	// high-water mark — otherwise it is sticky in one direction and the
	// saving evaporates after any technical turn.
	stale := []ChatMessage{
		{Role: "system", Content: "you are rigrun"},
		{Role: "user", Content: "write a python script that parses csv"},
		{Role: "assistant", Content: "here you go"},
		{Role: "user", Content: "thanks"},
	}
	if got, reason := artifactTurnWantsProtocol(stale, false); got {
		t.Errorf("the gate fired on a plain \"thanks\" because an EARLIER turn mentioned python (%s). It must read the last user turn; conversation history is what the conversationHasArtifacts parameter is for.", reason)
	}

	// And the converse: an earlier turn of small talk must not suppress a
	// later request.
	fresh := []ChatMessage{
		{Role: "user", Content: "hi"},
		{Role: "assistant", Content: "hello"},
		{Role: "user", Content: "write me a bash script to rotate logs"},
	}
	if got, _ := artifactTurnWantsProtocol(fresh, false); !got {
		t.Error("the gate did not fire on the last turn of a conversation that opened with small talk")
	}

	// No user turn at all: inject rather than withhold.
	if got, reason := artifactTurnWantsProtocol([]ChatMessage{{Role: "system", Content: "x"}}, false); !got {
		t.Errorf("a request with no user turn was gated out (%s); withholding the protocol from a shape this function does not understand is a silent capability loss", reason)
	}
}

// TestArtifactWordStreamKeepsPathsWhole guards the one reduction detail the
// extension rule depends on.
func TestArtifactWordStreamKeepsPathsWhole(t *testing.T) {
	t.Parallel()

	got := artifactWordStream("Fix src/app.py, please!")
	if !strings.Contains(got, "src/app.py") {
		t.Errorf("artifactWordStream split a path into pieces: %q. With dots and slashes reduced to spaces, no file extension in any turn is visible to the gate and the strongest signal it has goes dark.", got)
	}
	// Whole-word matching must still hold, or "rewritten" matches "write".
	if containsWord(artifactWordStream("it was rewritten yesterday"), "write") {
		t.Error("containsWord matched inside a word; every verb in the list would fire on its own substrings")
	}
}

func TestM4ComputePromptSkipsArtifactProtocolAndFlagsToolsOffHint(t *testing.T) {
	t.Parallel()

	computePrompt := "Use Python to compute the SHA-256 of the text christmas and tell me the digest"
	if got, reason := artifactTurnWantsProtocol([]ChatMessage{{Role: "user", Content: computePrompt}}, false); got {
		t.Errorf("artifactTurnWantsProtocol(%q) = true (%s), want false so Tools-off compute prompt does not produce duplicate code + artifact", computePrompt, reason)
	}

	if !turnWantsCodeExecution([]ChatMessage{{Role: "user", Content: computePrompt}}) {
		t.Errorf("turnWantsCodeExecution(%q) = false, want true", computePrompt)
	}
	if !turnWantsCodeExecution([]ChatMessage{{Role: "user", Content: "Run Python to calculate 2**64"}}) {
		t.Error("turnWantsCodeExecution(Run Python...) = false, want true")
	}
	for _, nonExec := range []string{
		"Write a JavaScript function that adds two numbers. Code only.",
		"Create a single-file HTML dice roller page.",
		"What is 2+2?",
		"hi",
	} {
		if turnWantsCodeExecution([]ChatMessage{{Role: "user", Content: nonExec}}) {
			t.Errorf("turnWantsCodeExecution(%q) = true, want false", nonExec)
		}
	}
}

func TestP1ToolsOffCodeExecutionInjectsNoFabricationSystemNote(t *testing.T) {
	t.Parallel()

	computePrompt := "Use Python to compute the SHA-256 of the text christmas and tell me the digest"

	// With Tools off and an existing system message, append the no-execution /
	// no-fabricated-output note into the leading system message (idempotently).
	req := ChatCompletionRequest{
		ToolsEnabled: false,
		Messages: []ChatMessage{
			{Role: "system", Content: "You are RigRun."},
			{Role: "user", Content: computePrompt},
		},
	}
	injectToolsOffCodeExecNote(&req)
	if !strings.Contains(req.Messages[0].Content, toolsOffCodeExecutionSystemNote) {
		t.Fatalf("expected leading system message to carry toolsOffCodeExecutionSystemNote, got %q", req.Messages[0].Content)
	}
	if len(req.Messages) != 2 {
		t.Fatalf("expected note to merge into existing leading system message, got %d messages", len(req.Messages))
	}
	before := req.Messages[0].Content
	injectToolsOffCodeExecNote(&req)
	if req.Messages[0].Content != before {
		t.Error("injectToolsOffCodeExecNote duplicated the note on a second call")
	}

	// With Tools off and NO leading system message, prepend one.
	bareReq := ChatCompletionRequest{
		ToolsEnabled: false,
		Messages:     []ChatMessage{{Role: "user", Content: computePrompt}},
	}
	injectToolsOffCodeExecNote(&bareReq)
	if len(bareReq.Messages) != 2 || bareReq.Messages[0].Role != "system" || !strings.Contains(bareReq.Messages[0].Content, "cannot run") {
		t.Fatalf("expected prepended system note when no system message existed, got %+v", bareReq.Messages)
	}

	// Negative controls: Tools enabled, or non-execution prompt.
	toolsOnReq := ChatCompletionRequest{
		ToolsEnabled: true,
		Messages: []ChatMessage{
			{Role: "system", Content: "You are RigRun."},
			{Role: "user", Content: computePrompt},
		},
	}
	injectToolsOffCodeExecNote(&toolsOnReq)
	if strings.Contains(toolsOnReq.Messages[0].Content, toolsOffCodeExecutionSystemNote) {
		t.Error("must not inject tools-off note when ToolsEnabled is true")
	}

	nonExecReq := ChatCompletionRequest{
		ToolsEnabled: false,
		Messages: []ChatMessage{
			{Role: "system", Content: "You are RigRun."},
			{Role: "user", Content: "Write a JavaScript function that adds two numbers. Code only."},
		},
	}
	injectToolsOffCodeExecNote(&nonExecReq)
	if strings.Contains(nonExecReq.Messages[0].Content, toolsOffCodeExecutionSystemNote) {
		t.Error("must not inject tools-off note on non-execution prompts")
	}
}

func TestR6_InjectToolsOffCodeExecNoteLogsWhenItFires(t *testing.T) {
	var buf bytes.Buffer
	origOut := log.Writer()
	origFlags := log.Flags()
	log.SetOutput(&buf)
	log.SetFlags(0)
	t.Cleanup(func() {
		log.SetOutput(origOut)
		log.SetFlags(origFlags)
	})

	req := ChatCompletionRequest{
		Model:          "gemma3:4b",
		ConversationID: "conv_r6_log",
		ToolsEnabled:   false,
		Messages: []ChatMessage{
			{Role: "system", Content: "You are RigRun."},
			{Role: "user", Content: "Use Python to compute the SHA-256 of the text christmas and tell me the digest"},
		},
	}
	injectToolsOffCodeExecNote(&req)
	got := buf.String()
	if !strings.Contains(got, "TOOLS_OFF_CODE_NOTE_INJECTED") {
		t.Fatalf("expected TOOLS_OFF_CODE_NOTE_INJECTED log line when note fires, got %q", got)
	}
	if !strings.Contains(got, "model=gemma3:4b") || !strings.Contains(got, "conv=conv_r6_log") {
		t.Errorf("log line should include model and conv, got %q", got)
	}

	// Second call is idempotent and must not log again.
	buf.Reset()
	injectToolsOffCodeExecNote(&req)
	if buf.Len() != 0 {
		t.Errorf("idempotent second call should not emit duplicate log line, got %q", buf.String())
	}

	// Tools-on call must not log.
	buf.Reset()
	toolsOn := ChatCompletionRequest{
		Model:        "gemma3:4b",
		ToolsEnabled: true,
		Messages: []ChatMessage{
			{Role: "user", Content: "Use Python to compute the SHA-256 of the text christmas and tell me the digest"},
		},
	}
	injectToolsOffCodeExecNote(&toolsOn)
	if buf.Len() != 0 {
		t.Errorf("tools-on call must not log TOOLS_OFF_CODE_NOTE_INJECTED, got %q", buf.String())
	}
}

// TestArtifactGateFiresOnEveryMeasuredPrompt is what lets the 75% hit rate be
// carried forward rather than re-measured.
//
// The local-model measurement (artifact_localmodel_measure_test.go) sends the
// protocol unconditionally and reports 27/36 = 75% across three models. That
// number transfers to a gated build only if the gate sends the protocol on
// every one of those requests -- and if it does, the prompt is byte-identical
// and so is the measurement. This asserts it against the measurement's own
// table rather than a copy of it, so editing the probes cannot leave a stale
// claim behind.
func TestArtifactGateFiresOnEveryMeasuredPrompt(t *testing.T) {
	t.Parallel()

	for _, pr := range artifactMeasurePrompts {
		if !pr.Want {
			continue
		}
		got, reason := artifactTurnWantsProtocol(
			[]ChatMessage{{Role: "user", Content: pr.Text}}, false,
		)
		if !got {
			t.Errorf("the gate withholds the protocol from measure probe %q (%s), so the 75%% hit rate measured with it cannot be claimed for a gated build -- that probe would now be measuring a turn with no protocol at all",
				pr.Name, reason)
		}
	}
}

func TestArtifactGateSkipsPlainProseEssayRequests(t *testing.T) {
	t.Parallel()

	for _, prompt := range []string{
		"Write a 600 word essay on the history of lighthouses.",
		"Write two paragraphs about photosynthesis.",
		"Write a short poem about winter.",
	} {
		if got, reason := artifactTurnWantsProtocol([]ChatMessage{{Role: "user", Content: prompt}}, false); got {
			t.Errorf("artifactTurnWantsProtocol(%q) = true (%s), want false so prose essays are not turned into HTML code artifacts", prompt, reason)
		}
	}
}

func TestArtifactGateSkipsInlineCodeOnlySnippetRequests(t *testing.T) {
	t.Parallel()

	for _, prompt := range []string{
		"Write a JavaScript function that adds two numbers. Code only.",
		"Give me a Python one-liner to reverse a list. Inline code only.",
	} {
		if got, reason := artifactTurnWantsProtocol([]ChatMessage{{Role: "user", Content: prompt}}, false); got {
			t.Errorf("artifactTurnWantsProtocol(%q) = true (%s), want false so explicit 'Code only.' snippet turns render an inline highlighted code block", prompt, reason)
		}
	}

	// Whole-file / page requests still receive the artifact protocol even if "code only" is appended.
	if got, _ := artifactTurnWantsProtocol([]ChatMessage{{Role: "user", Content: "Create a single-file HTML dice roller page. Code only."}}, false); !got {
		t.Error("expected single-file HTML page request to keep receiving the artifact protocol")
	}
}

func TestCodeResultRequestsKeepToolsAndDeliverablesDoNot(t *testing.T) {
	t.Parallel()

	wantResult := []string{
		"Use Python to simulate 2,000,000 random dart throws at a unit square, estimate pi from the fraction that land inside the quarter circle, and report the estimate and its error against math.pi.",
		"Use Python to calculate the 300th Fibonacci number and tell me the result.",
		"Use Python to count how many primes are below 1,000,000 and tell me the result",
		"Using Python, estimate the integral of sin(x) from 0 to pi",
		"Use code to work out how many seconds are in a leap year",
		"Use Python to find the sum of the first 100 squares",
		"Use Python to sort this list and show me the output: 5, 3, 9, 1",
		"What is 2**100? Use Python.",
		"Use the code tool to check whether 1,000,003 is prime",
	}
	wantDeliverable := []string{
		"Create a single-file HTML page with a stopwatch",
		"Write a thread-safe LRU cache in Python with O(1) get and put",
		"Write a Python function to parse JSON with error handling",
		"Generate a TypeScript interface from this JSON",
		"Build me a React component for a pricing table",
	}
	for _, p := range wantResult {
		msgs := []ChatMessage{{Role: "user", Content: p}}
		if !turnWantsAgenticToolExecution(msgs) {
			t.Errorf("turnWantsAgenticToolExecution(%q) = false, want true", p)
		}
		if !turnWantsCodeExecution(msgs) {
			t.Errorf("turnWantsCodeExecution(%q) = false, want true", p)
		}
	}
	for _, p := range wantDeliverable {
		msgs := []ChatMessage{{Role: "user", Content: p}}
		if turnWantsAgenticToolExecution(msgs) {
			t.Errorf("turnWantsAgenticToolExecution(%q) = true, want false", p)
		}
		if turnWantsCodeExecution(msgs) {
			t.Errorf("turnWantsCodeExecution(%q) = true, want false", p)
		}
	}
}

// The Continue button sends fixed text; it must not be read as a creation request.
func TestArtifactGateIgnoresTheFixedContinuePrompt(t *testing.T) {
	t.Parallel()
	prompt := "Continue your previous answer from exactly where it stopped. Do not repeat anything you already wrote and do not start over. If it stopped inside a fenced code block, first reopen that block with the same opening fence and language tag, then carry on from there."
	if got, reason := artifactTurnWantsProtocol([]ChatMessage{{Role: "user", Content: prompt}}, false); got {
		t.Errorf("continue prompt wanted the artifact protocol (%s), want false", reason)
	}
	// A real request that merely mentions continuing still goes through the rules.
	if got, _ := artifactTurnWantsProtocol([]ChatMessage{{Role: "user", Content: "Create a single-file HTML dice roller page."}}, false); !got {
		t.Error("a genuine creation request lost the artifact protocol")
	}
}
