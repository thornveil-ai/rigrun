// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// P2-7. The build loop widened a module's public surface without being asked.
//
// The P2-4 run produced merge-quality work on a real QA finding and one line
// nobody wanted: `export default ConversationItem;`. Unrequested, unused,
// redundant — both call sites import it by name — and the coder said out loud
// where it came from: "added the required default export". Required by the
// BLIND SPEC AUTHOR's import style. The UI advocate approved it, because it was
// shown the finished component rather than the change, and an export is
// invisible in a finished component.
//
// That is the built-but-never-joined defect this ledger exists to remove, being
// manufactured by the thing meant to remove it — and an orphan detector now
// fails CI on exactly that shape, so the diff could not have merged.
//
// The fixtures below are the real case, reduced: a component that already
// exists, two call sites that already import it by name, and a task about a tap
// target that says nothing about exports.

const ciBefore = `import React from 'react';

export function ConversationItem({ title }: { title: string }) {
  return (
    <button className="h-5 w-5" aria-label="conversation actions">
      {title}
    </button>
  );
}
`

// ciFixed is the change that was actually wanted: 20px becomes 24px.
const ciFixed = `import React from 'react';

export function ConversationItem({ title }: { title: string }) {
  return (
    <button className="h-6 w-6" aria-label="conversation actions">
      {title}
    </button>
  );
}
`

// ciFixedWidened is the same change with the line nobody asked for.
const ciWidened = ciFixed + "\nexport default ConversationItem;\n"

// Two call sites, both using the named import — which is what makes the default
// export dead on arrival rather than merely unrequested.
const ciSidebar = `import { ConversationItem } from './ConversationItem';

export function Sidebar() {
  return <ConversationItem title="one" />;
}
`

const ciList = `import { ConversationItem } from './ConversationItem';

export function List() {
  return <ConversationItem title="two" />;
}
`

// surfaceRepo writes the reduced case to disk and loads it as a baseline.
func surfaceRepo(t *testing.T) *Baseline {
	t.Helper()
	root := t.TempDir()
	for rel, body := range map[string]string{
		"src/ConversationItem.tsx": ciBefore,
		"src/Sidebar.tsx":          ciSidebar,
		"src/List.tsx":             ciList,
	} {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	base, err := LoadBaseline(root, DefaultBaselineLimits())
	if err != nil {
		t.Fatalf("LoadBaseline: %v", err)
	}
	return base
}

func tapTargetPlan() Plan {
	return Plan{Goal: "make the conversation action button hittable", Tasks: []Task{{
		ID:     "T1",
		Title:  "Give the conversation action button a 24px minimum target size",
		Detail: "The button is 20x20. WCAG 2.2 SC 2.5.8 wants at least 24x24. Change as little as possible.",
		Files:  []string{"src/ConversationItem.tsx"},
		Criteria: []Criterion{
			{ID: "T1-AC1", Text: "The conversation action button is at least 24px in both dimensions."},
		},
	}}}
}

// surfaceRunner wires scripted models around the reduced repository.
func surfaceRunner(t *testing.T, coderReplies []string, mut func(*Config)) (*harness, *Baseline) {
	t.Helper()
	base := surfaceRepo(t)
	h := newHarness(t, func(cfg *Config) {
		cfg.Baseline = base
		cfg.ScratchDir = t.TempDir()
		// The compile gate is off deliberately. This item is about the DIFF, and
		// the property under test is decidable without a toolchain — wiring tsc
		// in would make the test measure whether Node is installed.
		cfg.SkipCompileGate = true
		cfg.SkipTests = true
		cfg.SkipBreaker = true
		cfg.SkipUIReview = true
		cfg.MaxAttempts = len(coderReplies)
		if mut != nil {
			mut(cfg)
		}
	})
	h.coder.replies = coderReplies
	h.verifier.replies = []string{
		`{"criteria":[{"id":"T1-AC1","met":true,"why":"h-6 w-6 is 24px"}],"summary":"ok"}`}
	h.breaker.replies = []string{cleanBreaker}
	return h, base
}

func tsxReply(body string) string {
	return "src/ConversationItem.tsx\n" + fence("tsx", body)
}

// TestUnrequestedExportIsRefusedAndStripped is the P2-7 verification, verbatim
// on its first clause: "A builder diff adds no public surface the goal did not
// ask for."
//
// The coder is pushed the way the real one was — its first answer carries the
// unrequested default export — and the loop has to reject that answer, tell it
// exactly what to remove, and end with a diff that does not contain it.
func TestUnrequestedExportIsRefusedAndStripped(t *testing.T) {
	h, _ := surfaceRunner(t, []string{tsxReply(ciWidened), tsxReply(ciFixed)}, nil)

	var events []Event
	h.runner.OnEvent = func(e Event) { events = append(events, e) }

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	res := h.runner.RunPlan(ctx, tapTargetPlan(), "")
	tr := findResult(t, res.Results, "T1")

	// 1. The first attempt was rejected, and the record says why.
	if len(tr.Attempts) < 2 {
		t.Fatalf("the widened attempt was accepted: only %d attempt(s) ran.\n"+
			"The coder added `export default ConversationItem;` — unrequested, unused, and "+
			"duplicating a named export both call sites already use — and the loop had no "+
			"opinion about it.\n%s", len(tr.Attempts), describeResults(res.Results))
	}
	first := tr.Attempts[0]
	if len(first.Surface) == 0 {
		t.Fatalf("attempt 1 recorded no surface finding: %+v", first)
	}
	var named bool
	for _, e := range first.Surface {
		if e.Name == "default" {
			named = true
			if e.Aliases != "ConversationItem" {
				t.Errorf("the finding does not say the default merely re-spells the named export: %+v", e)
			}
		}
	}
	if !named {
		t.Errorf("the default export was not the finding: %+v", first.Surface)
	}

	// 2. The coder was told what to remove, in words it can act on.
	second := h.coder.lastCall()
	if !strings.Contains(second, "PUBLIC API THIS TASK DID NOT ASK FOR") {
		t.Error("the objection never reached the coder, so the next attempt is a coin toss")
	}
	if !strings.Contains(second, "export default ConversationItem") {
		t.Error("the objection did not quote the offending line back")
	}
	if !strings.Contains(second, "THE TEST IS WRONG") {
		t.Error("the objection does not resolve the tension that caused this. The coder was " +
			"obeying a failing import; telling it only to remove the export leaves it choosing " +
			"between two failures, and it will pick this one again.")
	}

	// 3. What came out has no extra door in it.
	var body string
	for _, f := range tr.Files {
		if SafeRelPath(f.Path) == "src/ConversationItem.tsx" {
			body = f.Content
		}
	}
	if body == "" {
		t.Fatalf("the task produced no ConversationItem.tsx: %+v", tr.Files)
	}
	if strings.Contains(body, "export default") {
		t.Errorf("the delivered file still widens the module's public API:\n%s", body)
	}
	if !strings.Contains(body, "h-6 w-6") {
		t.Errorf("the fix itself was lost along with the export:\n%s", body)
	}

	// 4. And it still passes, because the change that was asked for was fine.
	if tr.Status != StatusVerified {
		t.Errorf("the corrected attempt did not verify: %s / %s\n%s",
			tr.Status, tr.Err, describeEvents(events))
	}
}

// A widening that survives the attempt budget must not report verified.
//
// The gate would otherwise be advice. A diff carrying an unreachable export
// fails the repository's own CI (rigrun-desktop/scripts/orphan-check.mjs), so a
// loop that hands one over with a green badge is producing work that cannot
// merge and saying it is done.
func TestUnrequestedExportSurvivingTheBudgetIsNotVerified(t *testing.T) {
	h, _ := surfaceRunner(t, []string{tsxReply(ciWidened)}, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	res := h.runner.RunPlan(ctx, tapTargetPlan(), "")
	tr := findResult(t, res.Results, "T1")

	if tr.Status == StatusVerified {
		t.Fatalf("a diff that adds dead public API reported VERIFIED.\n%s",
			describeResults(res.Results))
	}
	if !strings.Contains(strings.ToLower(tr.Err), "surface") {
		t.Errorf("the reason does not name what is wrong: %q", tr.Err)
	}
}

// The gate must not argue with work that was asked for.
//
// A gate that fires on ordinary changes is a gate that gets switched off, and
// the two directions together are the only thing showing it reads the diff
// rather than reaching a fixed conclusion.
func TestRequestedChangeIsNotCalledWidening(t *testing.T) {
	h, _ := surfaceRunner(t, []string{tsxReply(ciFixed)}, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	res := h.runner.RunPlan(ctx, tapTargetPlan(), "")
	tr := findResult(t, res.Results, "T1")

	if tr.Status != StatusVerified {
		t.Fatalf("a clean fix was not verified: %s / %s\n%s", tr.Status, tr.Err,
			describeResults(res.Results))
	}
	for _, a := range tr.Attempts {
		if len(a.Surface) > 0 {
			t.Errorf("a change that widened nothing was reported as widening: %+v", a.Surface)
		}
	}
}

// TestInterfaceReviewSeesTheDiffNotJustTheComponent is the P2-7 verification's
// second clause: "the adjudicator reviews the diff rather than the interface."
//
// The surface gate is switched OFF here on purpose. The two halves of this item
// are independent — a reviewer that cannot see a change is broken whether or not
// something upstream caught it — and leaving the gate on would mean this test
// passed because the widening never reached the reviewer.
func TestInterfaceReviewSeesTheDiffNotJustTheComponent(t *testing.T) {
	h, _ := surfaceRunner(t, []string{tsxReply(ciWidened)}, func(cfg *Config) {
		cfg.SkipUIReview = false
		cfg.SkipSurfaceGate = true
	})
	h.breaker.replies = []string{
		`{"against":"the extra export is dead","for":"the target size fix is right",` +
			`"ruling":"narrow","because":"the diff adds an export nothing imports","simpler":"drop it"}`}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	res := h.runner.RunPlan(ctx, tapTargetPlan(), "")
	tr := findResult(t, res.Results, "T1")

	if tr.UIReview == nil {
		t.Fatal("no interface review was attached to a .tsx change")
	}
	shown := h.breaker.lastCall()
	if shown == "" {
		t.Fatal("the reviewer was never called")
	}

	// It has to be shown the CHANGE. The finished component is not enough: the
	// line that mattered is invisible in a rendered result.
	if !strings.Contains(shown, "@@") || !strings.Contains(shown, "THE DIFF") {
		t.Errorf("the reviewer was shown no diff, so it is reviewing the idea rather than the "+
			"change — which is exactly how an unrequested export was approved.\nprompt was:\n%s", shown)
	}
	if !strings.Contains(shown, `+export default ConversationItem;`) {
		t.Errorf("the added line is not in what the reviewer was shown:\n%s", shown)
	}

	// And it has to be told, in as many words, that this is public API nobody
	// asked for. "It was in the diff" is how every review that misses something
	// defends itself.
	if !strings.Contains(shown, "NO CRITERION ASKED FOR and NOTHING USES") {
		t.Errorf("the reviewer was not told which of these names is unasked-for:\n%s", shown)
	}
	// Its instructions must say a public name is its business. It ruled that an
	// export was not a UI decision, and it was right about the rules it had.
	if !strings.Contains(shown, "DOES THE DIFF ADD A PUBLIC NAME NOBODY ASKED FOR") {
		t.Error("the reviewer is not asked about public surface at all")
	}
}

// --- the detector on its own ------------------------------------------------
//
// Driven through the same entry point the loop uses, with the cases that decide
// whether it is usable: it has to stay silent on a new module's own exports, on
// anything the task named, and on anything the project actually uses.

func gf(path, body string) GeneratedFile { return GeneratedFile{Path: path, Content: body} }

func TestSurfaceWideningKnowsWhatToIgnore(t *testing.T) {
	task := Task{
		ID: "T1", Title: "Add a slugify helper", Detail: "Lowercase and hyphenate.",
		Files:    []string{"src/slug.ts"},
		Criteria: []Criterion{{ID: "T1-AC1", Text: "slugify joins words with hyphens"}},
	}

	cases := []struct {
		name   string
		task   Task
		before []GeneratedFile
		world  []GeneratedFile
		owned  map[string]bool
		want   []string
	}{
		{
			name:  "a new module's own exports are its deliverable",
			task:  task,
			world: []GeneratedFile{gf("src/slug.ts", "export function slugify(s: string) { return s; }\nexport interface Opts { max: number }\n")},
			owned: map[string]bool{"src/slug.ts": true},
		},
		{
			name:  "a second door onto a new module is still a second door",
			task:  task,
			world: []GeneratedFile{gf("src/slug.ts", "export function slugify(s: string) { return s; }\nexport default slugify;\n")},
			owned: map[string]bool{"src/slug.ts": true},
			want:  []string{"default"},
		},
		{
			name:   "an export added to an existing module that nothing uses",
			task:   task,
			before: []GeneratedFile{gf("src/slug.ts", "export function slugify(s: string) { return s; }\n")},
			world: []GeneratedFile{
				gf("src/slug.ts", "export function slugify(s: string) { return s; }\nexport const SEPARATOR = '-';\n"),
			},
			owned: map[string]bool{"src/slug.ts": true},
			want:  []string{"SEPARATOR"},
		},
		{
			name:   "…unless something uses it",
			task:   task,
			before: []GeneratedFile{gf("src/slug.ts", "export function slugify(s: string) { return s; }\n")},
			world: []GeneratedFile{
				gf("src/slug.ts", "export function slugify(s: string) { return s; }\nexport const SEPARATOR = '-';\n"),
				gf("src/title.ts", "import { SEPARATOR } from './slug';\nexport const j = SEPARATOR;\n"),
			},
			owned: map[string]bool{"src/slug.ts": true},
		},
		{
			name: "…or unless the task asked for it",
			task: Task{ID: "T1", Title: "Expose SEPARATOR", Detail: "Export the separator.",
				Criteria: []Criterion{{ID: "T1-AC1", Text: "SEPARATOR is exported"}}},
			before: []GeneratedFile{gf("src/slug.ts", "export function slugify(s: string) { return s; }\n")},
			world: []GeneratedFile{
				gf("src/slug.ts", "export function slugify(s: string) { return s; }\nexport const SEPARATOR = '-';\n"),
			},
			owned: map[string]bool{"src/slug.ts": true},
		},
		{
			name: "a TEST is not a consumer",
			task: task,
			before: []GeneratedFile{
				gf("src/slug.ts", "export function slugify(s: string) { return s; }\n"),
			},
			world: []GeneratedFile{
				gf("src/slug.ts", "export function slugify(s: string) { return s; }\nexport default slugify;\n"),
				gf("src/slug.spec.test.ts", "import slugify from './slug';\nit('x', () => slugify('a'));\n"),
			},
			owned: map[string]bool{"src/slug.ts": true},
			want:  []string{"default"},
		},
		{
			name:   "a real default import IS a consumer",
			task:   task,
			before: []GeneratedFile{gf("src/slug.ts", "export function slugify(s: string) { return s; }\n")},
			world: []GeneratedFile{
				gf("src/slug.ts", "export function slugify(s: string) { return s; }\nexport default slugify;\n"),
				gf("src/app.ts", "import slugify from './slug';\nexport const x = slugify('a');\n"),
			},
			owned: map[string]bool{"src/slug.ts": true},
		},
		{
			name: "Go: an exported helper added to an existing file that nothing calls",
			task: Task{ID: "T1", Title: "Trim the input", Detail: "Trim before hashing.",
				Criteria: []Criterion{{ID: "T1-AC1", Text: "leading space is ignored"}}},
			before: []GeneratedFile{gf("slug/slug.go", "package slug\n\nfunc Slugify(s string) string { return s }\n")},
			world: []GeneratedFile{
				gf("slug/slug.go", "package slug\n\nfunc Slugify(s string) string { return Normalise(s) }\n\nfunc Normalise(s string) string { return s }\n"),
			},
			owned: map[string]bool{"slug/slug.go": true},
			want:  []string{"Normalise"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := SurfaceWidening(tc.task, tc.before, tc.world, tc.owned)
			var names []string
			for _, e := range got {
				names = append(names, e.Name)
			}
			if strings.Join(names, ",") != strings.Join(tc.want, ",") {
				t.Fatalf("widening = %v, want %v\n(findings: %+v)", names, tc.want, got)
			}
		})
	}
}

// A surface rejection is a fact about the CODE, so it survives a restart.
//
// The distinction is the one P2-5 drew and it cuts the other way here. A
// refusal is a fact about the MACHINE and must NOT carry, because the user's
// next move is to install the thing it named. A widening is a fact about the
// last answer: it still had an unrequested export in it after the process
// restarted. Dropping it makes the resumed run ask the identical question, get
// the identical extra export, and spend an attempt rediscovering what the
// previous run already knew — the plateau P2-1 exists to remove.
func TestSurfaceRejectionSurvivesAResume(t *testing.T) {
	plan := Plan{Goal: "g", Tasks: []Task{{ID: "T1", Files: []string{"src/ConversationItem.tsx"}}}}
	completed := []TaskResult{{
		Task: Task{ID: "T1"}, Status: StatusUnverified,
		Final: tsxReply(ciWidened),
		Attempts: []Attempt{{
			N:       1,
			Code:    tsxReply(ciWidened),
			Compile: &GateResult{Ran: true, OK: true},
			Surface: []Export{{
				Path: "src/ConversationItem.tsx", Name: "default",
				Decl: "export default ConversationItem;", Aliases: "ConversationItem",
			}},
			Err: "the diff widens the module's public surface",
		}},
	}}

	r := &Runner{cfg: Config{Completed: completed}}
	pf, ok := r.carriedFailures(plan, r.carriedResults(plan))["T1"]
	if !ok {
		t.Fatal("a task that ended on a surface rejection remembered nothing. The next run will " +
			"ask the same question and be handed the same unrequested export.")
	}
	if !strings.Contains(pf.CompileOutput, "export default ConversationItem") {
		t.Errorf("the objection did not survive: %q", pf.CompileOutput)
	}
	if !strings.Contains(pf.Code, "export default") {
		t.Errorf("the answer the objection refers to did not survive: %q", pf.Code)
	}

	// The asymmetry it must not break: a REFUSAL is about the machine, and a
	// machine can be fixed between runs. Nothing may be remembered from one.
	refused := []TaskResult{{
		Task: Task{ID: "T1"}, Status: StatusFailed, Final: tsxReply(ciFixed),
		Attempts: []Attempt{{
			N: 1, Code: tsxReply(ciFixed),
			Compile: &GateResult{Refused: true, Skipped: "npx is not installed on this machine"},
			Err:     "npx is not installed on this machine",
		}},
	}}
	r2 := &Runner{cfg: Config{Completed: refused}}
	if got := r2.carriedFailures(plan, r2.carriedResults(plan)); len(got) != 0 {
		t.Errorf("a refusal was remembered as a fact about the code: %v\n"+
			"The user's likely next move is to install what it named; the next run must ask again "+
			"rather than remember the answer.", got)
	}
}

// A helper the loop leans on: `export default X` above `export function X` is
// the commonest arrangement in React files, and a version that missed it would
// call the sharpest case in the class an ordinary new export.
func TestDefaultExportIsRecognisedAsARespelling(t *testing.T) {
	src := "export default ConversationItem;\n\nexport function ConversationItem() { return null }\n"
	var found bool
	for _, e := range exportsOf("src/x.tsx", src) {
		if e.Name == "default" {
			found = true
			if e.Aliases != "ConversationItem" {
				t.Errorf("a default export re-spelling a named one was not recognised: %+v", e)
			}
		}
	}
	if !found {
		t.Fatal("the default export was not detected at all")
	}
	// And the honest negative: a default export of something genuinely new is
	// not a duplicate, whatever else may be wrong with it.
	for _, e := range exportsOf("src/y.tsx", "export default () => null;\n") {
		if e.Name == "default" && e.Aliases != "" {
			t.Errorf("an anonymous default export was called a re-spelling of %q", e.Aliases)
		}
	}
}

// The blind test author's import style is the pressure that caused all of this,
// and half the fix is that a default import of a module with no default export
// is corrected in the TEST rather than paid for by the module.
func TestNoDefaultExportIsATestSlipNotAMissingExport(t *testing.T) {
	const diag = `src/x.spec.test.tsx(2,8): error TS1192: Module '"./ConversationItem"' has no default export.`
	if !mechanicalTestError(diag) {
		t.Fatal("a spec file that default-imports a module with no default export is not treated as " +
			"a correctable test slip. Left unrecognised, that failure travels to the CODER as a fact " +
			"about the code, and the coder resolves it the only way it can: by adding the export.")
	}
	// Still narrow. The class this must not swallow is the author reaching for
	// something that does not exist, which no amount of re-asking conjures.
	if mechanicalTestError(`src/x.spec.test.ts(3,1): error TS2304: Cannot find name 'Nope'.`) {
		t.Error("an invented name was treated as a mechanical slip; that retry recovered nothing in " +
			"fourteen attempts and is deliberately excluded")
	}
}

// The two prompts that produce the pressure must both say so.
//
// Prompts are not a gate and this test does not pretend otherwise — it pins that
// the instruction EXISTS, because the mechanism above only catches the widening
// after it has cost an attempt, and the cheapest fix is for neither model to
// reach for it.
func TestBothHalvesOfThePressureAreAddressed(t *testing.T) {
	if !strings.Contains(testerSystem, "IMPORT ONLY WHAT THE SURFACE EXPORTS") {
		t.Error("the blind test author is not told that its import style rewrites the module")
	}
	if !strings.Contains(coderSystem, "DO NOT ADD PUBLIC API THE TASK DID NOT ASK FOR") {
		t.Error("the coder is not told to leave the surface alone")
	}
	if !strings.Contains(tsProjectContext(), "USE NAMED IMPORTS") {
		t.Error("the TypeScript project facts do not state the import rule, so a task that " +
			"never reaches the system prompt's list still gets the habit")
	}
	// And the rule has to reach the author, not merely exist in a constant. The
	// tester prompt is assembled by testerUser, and a rule in a system string
	// that the user message contradicts is worse than no rule.
	asked := testerUser(
		Task{ID: "T1", Title: "t", Criteria: []Criterion{{ID: "T1-AC1", Text: "c"}}},
		"export function thing(): void", "", "src/thing.spec.test.ts", "", "", nil, "")
	if !strings.Contains(asked, "USE NAMED IMPORTS") {
		t.Errorf("the assembled tester request for a TypeScript file does not carry the import "+
			"rule:\n%s", asked)
	}
}
