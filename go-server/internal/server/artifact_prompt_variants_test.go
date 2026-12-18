// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"strings"
	"testing"
)

// THE TOKEN TAX (P0-198) — CANDIDATE PROMPTS, AND THE RULE THAT KEEPS THEM HONEST
//
// The artifact protocol was injected on every turn that carries a conversation
// id against any model over 1B. Measured through Ollama's own
// prompt_eval_count, the shipped prompt is ~1003 prompt tokens of gemma4:e4b's
// 8192-token window — 12%, paid on the overwhelming majority of turns that
// will never produce an artifact.
//
// P0-190 established the number that any shrink has to beat: 75% hit across
// three local models, false positives 0/18. A variant that saves tokens and
// drops the hit rate is a regression, and only a measurement against the SAME
// requests and the SAME models can tell which one you have.
//
// So the candidates live HERE, in the harness, and the winner is PROMOTED into
// buildArtifactSystemPrompt. Nothing ships on an argument about wording.
//
// MEASURED 2026-09-12, three models via Ollama, trials=2, n=12 artifact-wanting
// and n=6 control turns per model. The token column is the host's own
// prompt_eval_count for the turn as sent minus the same turn with the artifact
// message removed -- a measured tax, not chars/4:
//
//   variant  chars  tokens    hit     12b    26b    e4b    false positives
//   prod      3870    1003  27/36 75%  7/12   8/12  12/12  0/18
//   compact   2153     570  23/36 64%  6/12   5/12  12/12  0/18
//   minimal   1273     357  20/36 56%  5/12   7/12   8/12  0/18
//
// NO CANDIDATE WAS PROMOTED. The hit rate tracks the length, monotonically,
// with no plateau to stop at, and every miss in all three runs was NO_TAG --
// a markdown fence where a tag belonged, the same failure P0-190 fixed by
// ADDING words. See the full reading in buildArtifactSystemPrompt's comment.
// The token tax is being paid by artifact_gate.go, which narrows WHEN this
// prompt is sent rather than what it says.
//
// The candidates are kept, not deleted. A future model family may answer
// differently and re-running the ablation should cost one env var
// (RIGRUN_ARTIFACT_PROMPT_VARIANT) rather than another afternoon of writing.
//
// artifactPromptVariant("prod") calls the production builder rather than
// restating it: the shipped prompt must be measured as shipped, or the
// comparison is between two test fixtures.

// artifactPromptVariant returns the candidate system prompt for a variant name.
// Unknown names panic — a measurement that silently fell back to the baseline
// and reported it under another name is worse than no measurement.
func artifactPromptVariant(name, nonce string) string {
	switch name {
	case "", "prod":
		return buildArtifactSystemPrompt(nonce)
	case "nowhen":
		return artifactPromptNoWhen(nonce)
	case "compact":
		return artifactPromptCompact(nonce)
	case "minimal":
		return artifactPromptMinimal(nonce)
	default:
		panic("unknown artifact prompt variant: " + name +
			" (known: prod, nowhen, compact, minimal)")
	}
}

// artifactPromptNoWhen is the NEGATIVE CONTROL: the shipped prompt with the
// WHEN TO USE ONE section removed, i.e. the prompt as it stood before P0-190.
// It is here so a run of this harness can reproduce the 53% baseline the
// previous measurement reported. A harness that cannot reproduce a known
// number is not licensed to report a new one.
//
// Derived from the production string by cutting at its own section boundaries,
// so it cannot drift away from what the prompt actually says.
func artifactPromptNoWhen(nonce string) string {
	full := buildArtifactSystemPrompt(nonce)
	start := strings.Index(full, "WHEN TO USE ONE.")
	end := strings.Index(full, "Use this EXACT format")
	if start < 0 || end < 0 || end <= start {
		panic("artifactPromptNoWhen: the production prompt no longer has the section boundaries this control cuts on (WHEN TO USE ONE. / Use this EXACT format). Re-derive the control rather than measuring against a cut that silently did nothing.")
	}
	return full[:start] + full[end:]
}

// artifactPromptCompact is candidate C.
//
// Same semantics as the shipped prompt, ~60% fewer characters. Everything the
// repo's string assertions pin is still here, because each of those pins
// records a pipeline that goes dead without it:
//
//	"just output the code block" / OVERRIDES   the P0-190 conflict resolution
//	"three backticks"                          the decision point, not advice
//	"ONLY for a fragment"                      the negative half, which is what
//	                                           keeps false positives at 0/18
//	"path=" / "ONE ARTIFACT PER FILE"          the whole path pipeline
//	"SAME path" / "next version"               versioning vs. main_v2.go
//	the exact-match nonce rule                 authentication, not formatting
//
// What was cut is prose that restated those rules a second and third time: the
// five worked path examples, the six-bullet path-rules list, the standalone
// RULES enumeration whose items are now inline with the format block, and the
// paragraph explaining why a fragment is not an artifact.
//
// MEASURED AND REJECTED: 23/36 = 64% against the shipped prompt's 75%, for 433
// tokens saved. gemma4:e4b held 12/12; the whole loss landed on 12b and 26b.
func artifactPromptCompact(nonce string) string {
	return `You can create artifacts for structured content (code, documents, diagrams, HTML, SVG).

WHEN TO USE ONE. This OVERRIDES any earlier instruction telling you to "just output the code block" for Mermaid or HTML, and any earlier instruction to answer in markdown. Those describe turns where artifacts are unavailable. On this turn they are available, so this rule wins.

The test, applied at the moment you are about to type three backticks: if what would go inside them is complete enough to run or save on its own — a file, a script, a program, a component, a Mermaid diagram, an HTML page, an SVG, a document — emit an artifact INSTEAD of a markdown code fence. Never both. Keep an ordinary fence ONLY for a fragment that illustrates a sentence: one line, a shell command, a few lines of a file you are pointing at.

FORMAT — use this EXACT shape. A tag missing any of these is discarded:

<artifact v="1" id="art_<your-unique-id>" nonce="` + nonce + `" type="code" language="python" path="src/app.py" title="Title">
content goes here
</artifact id="art_<your-unique-id>">

1. Open and close tags each start at column 0 on their own line.
2. The id starts with "art_", is alphanumeric/dash/underscore, is at least 8 characters overall, and is identical on the open and close tag.
3. v="1" is required.
4. The nonce attribute MUST exactly match: ` + nonce + `
5. Put raw content inside — no markdown fences within an artifact, and no nesting.

FILES. When the answer is a project, emit ONE ARTIFACT PER FILE, each with a path= attribute holding its project-relative path with the real extension (cmd/server/main.go, web/src/App.tsx, go.mod, Dockerfile). Forward slashes, never absolute, never "..". Emit every file the project needs to build, manifests included. One file, one artifact.

To revise a file, emit it again with the SAME path and the FULL new content — it becomes the next version rather than a second copy. Never invent "main_v2.go". Omit path for a standalone snippet with no file identity.

Supported types: code, document, mermaid, html, svg, react-component. Code artifacts need language.`
}

// artifactPromptMinimal is candidate M: the WHEN rule, the format, and the
// five tag constraints. No file/path section, no revision section.
//
// It is the honest floor of "the minimum that could work" — and it is a
// candidate rather than a straw man because the two sections it drops are the
// ones whose absence does not stop a tag from being ACCEPTED. If it holds the
// hit rate, the question becomes whether the path pipeline can be paid for
// separately; if it does not, the shipped prompt's length is buying something.
//
// MEASURED AND REJECTED: 20/36 = 56%, and this is the run that settles the
// question the compact one left open. gemma4:e4b, 12/12 under both longer
// prompts, falls to 8/12 here -- so the length is not buying instruction
// coverage for weak models, it is buying EMPHASIS against the identity
// prompt's competing fence rule, and every model pays when it is removed.
func artifactPromptMinimal(nonce string) string {
	return `You can create artifacts for structured content (code, documents, diagrams, HTML, SVG).

WHEN TO USE ONE. This OVERRIDES any earlier instruction telling you to "just output the code block" for Mermaid or HTML, and any earlier instruction to answer in markdown. On this turn artifacts are available, so this rule wins.

The test, applied at the moment you are about to type three backticks: if what would go inside them is complete enough to run or save on its own, emit an artifact INSTEAD of a markdown code fence. Never both. Keep an ordinary fence ONLY for a fragment that illustrates a sentence.

FORMAT — exact. A tag missing any of these is discarded:

<artifact v="1" id="art_<your-unique-id>" nonce="` + nonce + `" type="code" language="python" title="Title">
content goes here
</artifact id="art_<your-unique-id>">

1. Open and close tags each start at column 0 on their own line.
2. The id starts with "art_", is at least 8 characters, and is identical on both tags.
3. v="1" is required.
4. The nonce attribute MUST exactly match: ` + nonce + `
5. Raw content inside — no markdown fences within an artifact, no nesting.

Supported types: code, document, mermaid, html, svg, react-component. Code artifacts need language.`
}

// TestArtifactPromptVariantsAreWellFormed is the cheap gate that runs without
// a model. A candidate that does not carry the nonce, or that is not actually
// shorter, cannot be measured meaningfully — the run would burn an hour to
// report a difference that was never there.
func TestArtifactPromptVariantsAreWellFormed(t *testing.T) {
	t.Parallel()

	const nonce = "0123456789abcdef0123456789abcdef"
	base := len(buildArtifactSystemPrompt(nonce))

	for _, name := range []string{"nowhen", "compact", "minimal"} {
		p := artifactPromptVariant(name, nonce)
		if !strings.Contains(p, `nonce="`+nonce+`"`) {
			t.Errorf("variant %q does not show the nonce in its example open tag; every tag it produces would be rejected and the measurement would report a prompt failure as a model failure", name)
		}
		if name != "nowhen" && !strings.Contains(p, "The nonce attribute MUST exactly match: "+nonce) {
			t.Errorf("variant %q dropped the exact-match nonce rule", name)
		}
		if len(p) >= base {
			t.Errorf("variant %q is %d chars against the shipped prompt's %d — a variant that is not shorter has nothing to trade", name, len(p), base)
		}
		t.Logf("variant %-8s %d chars (%.0f%% of shipped %d)", name, len(p), 100*float64(len(p))/float64(base), base)
	}

	// The production builder must remain reachable under its own name, or the
	// baseline column of every table is measuring a fixture.
	if got := artifactPromptVariant("prod", nonce); got != buildArtifactSystemPrompt(nonce) {
		t.Error(`artifactPromptVariant("prod") no longer returns the production prompt verbatim`)
	}
}

// TestArtifactPromptVariantRejectsUnknownNames keeps the harness from
// measuring the baseline under a typo'd variant name and reporting it as a
// win. This is the "skip loudly" rule applied to a measurement selector.
func TestArtifactPromptVariantRejectsUnknownNames(t *testing.T) {
	t.Parallel()

	defer func() {
		if recover() == nil {
			t.Fatal("artifactPromptVariant accepted an unknown variant name without panicking; a typo in RIGRUN_ARTIFACT_PROMPT_VARIANT would silently measure the shipped prompt and label the row with the name that was never built")
		}
	}()
	_ = artifactPromptVariant("does-not-exist", "abc")
}

// activeArtifactPromptVariant is what the measurement harness selects with.
func activeArtifactPromptVariant() string {
	if v := os.Getenv("RIGRUN_ARTIFACT_PROMPT_VARIANT"); v != "" {
		return v
	}
	return "prod"
}
