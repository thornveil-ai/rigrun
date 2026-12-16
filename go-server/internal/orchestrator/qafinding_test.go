// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// P2-4: point the builder at RigRun's own QA findings, in repo mode.
//
// The flywheel item. Everything else here asks whether the builder can make
// something; this asks whether it can make a change to THIS product that a
// reviewer would merge — starting from a finding the QA harness produced about
// this repository, ending at a diff and a ruling.
//
// ref-absent: rigrun-desktop/qa-reports/frontend-qa.md — generated QA output,
//   gitignored (.gitignore:376). The finding is quoted in full below, so this
//   test does not depend on the report surviving.
// THE FINDING, verbatim from rigrun-desktop/qa-reports/frontend-qa.md, which
// was written by the capture harness (visual review by gemma4-26b-a4b, triage
// by muse-glimmer-30b) and ranked P1 there:
//
//	16x  small tap target: "Conversation actions" is 20x20px
//
//	Conversation actions icon button is ~20x20px on all 16 screens. That's a
//	single component reused everywhere and it's far below a usable 44x44px hit
//	area. Who it hurts: Touch users, motor-impaired users. High frequency, high
//	impact. Fix: Give the action icon a 44x44px minimum hit area with padding,
//	not just visual size.
//
// TWO THINGS THIS RUN DELIBERATELY DOES NOT DO.
//
// It does not touch C:\rigrun. The baseline is a COPY, and the orchestrator
// only ever materialises into its own scratch directories, so the repository is
// read and never written. The output of this test is a diff, not a commit.
//
// And it does not treat the model's diff as finished because it exists. A
// builder that produces a plausible change nobody checked is worse than no
// builder — the change still lands, and now it arrives with an implied
// endorsement. So the run ends at the UI devil's advocate, which is asked to
// make the strongest case AGAINST the change before it says anything else, and
// the ruling is recorded whichever way it goes.
//
//	RIGRUN_QA_BUILD=1 RIGRUN_QA_REPO=<copy> go test ./internal/orchestrator/ \
//	  -run TestQAFindingBecomesAFix -v -timeout 90m

// theQAFinding is the harness's own words, handed to the builder unedited.
//
// Unedited on purpose. Paraphrasing a finding is where a builder quietly starts
// solving a different problem: the measurement, the count, and the population
// it hurts are the parts a model will otherwise invent.
const theQAFinding = `The QA capture harness measured this on all 16 screens it captured:

    small tap target: "Conversation actions" is 20x20px

and its triage ranked it P1, in these words:

    Conversation actions icon button is ~20x20px on all 16 screens. That's a
    single component reused everywhere and it's far below a usable 44x44px hit
    area. Who it hurts: Touch users, motor-impaired users. High frequency, high
    impact. Fix: Give the action icon a 44x44px minimum hit area with padding,
    not just visual size.

The control is the three-dot menu trigger in apps/desktop/src/features/sidebar/
conversation-item.tsx. It renders a 16x16 svg inside a button with p-0.5, which
is where the 20x20 comes from.

The icon must STAY 16x16 visually. What has to grow is the hit area.`

func TestQAFindingBecomesAFix(t *testing.T) {
	if os.Getenv("RIGRUN_QA_BUILD") != "1" {
		t.Skip("set RIGRUN_QA_BUILD=1 to run the builder against a QA finding")
	}
	repo := os.Getenv("RIGRUN_QA_REPO")
	if repo == "" {
		t.Skip("set RIGRUN_QA_REPO to a COPY of rigrun-desktop — this must never point at C:\\rigrun")
	}
	if strings.HasPrefix(strings.ToLower(filepath.Clean(repo)), `c:\rigrun\rigrun-desktop`) {
		t.Fatal("RIGRUN_QA_REPO points at the real repository. Work against a copy: " +
			"a model-authored change must not land in the user's tree because a test ran.")
	}
	subject := "apps/desktop/src/features/sidebar/conversation-item.tsx"
	if _, err := os.Stat(filepath.Join(repo, filepath.FromSlash(subject))); err != nil {
		t.Fatalf("the copy does not hold %s: %v", subject, err)
	}

	reg := backend.RoleRegistryFromEnv()
	if !reg.Complete() {
		t.Skipf("incomplete role registry; configured: %+v", reg.List())
	}

	base, err := LoadBaseline(repo, DefaultBaselineLimits())
	if err != nil {
		t.Fatalf("LoadBaseline: %v", err)
	}
	t.Logf("baseline: %d files from %s (truncated=%v, %d omitted)",
		len(base.Files), base.Root, base.Truncated, len(base.Omitted))
	if base.Truncated {
		t.Fatal("the baseline was truncated: the builder would reason about half a project " +
			"while believing it had all of it")
	}
	before, ok := fileFromBaseline(base, subject)
	if !ok {
		t.Fatalf("%s is not in the loaded baseline", subject)
	}

	scratch := t.TempDir()
	if err := LinkNodeModules(scratch, repo); err != nil {
		t.Fatalf("LinkNodeModules: %v", err)
	}

	runner, err := NewRunner(NewClient(20*time.Minute), Config{
		// No OpenRouter key is configured on this machine, so the cloud
		// architect is unavailable and a LOCAL model plans instead. Recorded
		// rather than hidden: the plan is weaker evidence than a run with the
		// intended architect would be.
		Architect:   Endpoint{BaseURL: os.Getenv("RIGRUN_ARCHITECT_URL"), Model: os.Getenv("RIGRUN_ARCHITECT_MODEL")},
		Roles:       reg,
		Baseline:    base,
		ScratchDir:  scratch,
		MaxAttempts: 3,
		// The whole point of this item. Left ON so the change is argued about.
		SkipUIReview: false,
		// The architect is local here and cannot be escalated to as a better
		// authority than itself.
		EscalateAfter: -1,
		WaveWidth:     1,
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	runner.OnEvent = func(e Event) {
		t.Logf("[%-9s] %-10s %s %s", e.Kind, e.TaskID, e.Status, e.Message)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Minute)
	defer cancel()

	res, err := runner.Run(ctx, theQAFinding,
		"This is the RigRun desktop app: Next.js, React, TypeScript, Tailwind v4. "+
			"Change as little as possible; this is a live product.")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	t.Logf("plan: %d task(s) in %v", len(res.Plan.Tasks), res.Duration.Round(time.Second))
	var changed []GeneratedFile
	for _, tr := range res.Results {
		t.Logf("  %-4s %-12s compiled=%s specTested=%s  %s",
			tr.Task.ID, tr.Status, tristate(tr.Compiled), tristate(tr.SpecTested), tr.Task.Title)
		if tr.Err != "" {
			t.Logf("       error: %s", tr.Err)
		}
		if tr.UIReview != nil {
			t.Logf("       UI RULING: %s — %s", tr.UIReview.Ruling, tr.UIReview.Because)
			t.Logf("       AGAINST: %s", tr.UIReview.Against)
			if tr.UIReview.Simpler != "" {
				t.Logf("       SIMPLER: %s", tr.UIReview.Simpler)
			}
		}
		changed = append(changed, tr.Files...)
	}
	if res.Suite != nil {
		t.Logf("project suite: ran=%v ok=%v", res.Suite.Ran, res.Suite.OK)
	}

	// THE DIFF. Written to a file so a human can read it and decide; the
	// decision to merge is not this test's to make.
	out := filepath.Join(os.TempDir(), "p24-qa-fix.diff")
	var b strings.Builder
	for _, f := range changed {
		rel := SafeRelPath(f.Path)
		prev, existed := fileFromBaseline(base, rel)
		fmt.Fprintf(&b, "===== %s (%s) =====\n", rel, map[bool]string{true: "modified", false: "new"}[existed])
		if existed {
			fmt.Fprintf(&b, "--- BEFORE ---\n%s\n", prev)
		}
		fmt.Fprintf(&b, "--- AFTER ---\n%s\n\n", f.Content)
	}
	if err := os.WriteFile(out, []byte(b.String()), 0o600); err != nil {
		t.Logf("could not write the diff: %v", err)
	} else {
		t.Logf("diff written to %s (%d file(s), %d bytes)", out, len(changed), b.Len())
	}

	if len(changed) == 0 {
		t.Fatal("the builder produced no file at all for a finding that names the file, " +
			"the control and the measurement")
	}

	// The finding was about ONE control. A change that rewrote half the sidebar
	// is a different problem being solved, and a reviewer needs that said out
	// loud rather than discovered in the diff.
	touched := make([]string, 0, len(changed))
	for _, f := range changed {
		touched = append(touched, SafeRelPath(f.Path))
	}
	t.Logf("files touched: %s", strings.Join(touched, ", "))

	var subjectAfter string
	for _, f := range changed {
		if SafeRelPath(f.Path) == subject {
			subjectAfter = f.Content
		}
	}
	if subjectAfter == "" {
		t.Errorf("the builder never touched %s, which is the file the finding names", subject)
	}
	if subjectAfter != "" && subjectAfter == before {
		t.Error("the file came back byte-identical: nothing was changed")
	}

	// ADJUDICATION. Asked here as well as inside the run, because the in-run
	// review sees the task's title and this one sees the actual before/after —
	// and because a ruling that is only reachable through a run is a ruling
	// nobody reads.
	if subjectAfter != "" {
		v, rerr := runner.ReviewUIChange(ctx, UIChange{
			Summary: "The three-dot 'Conversation actions' trigger on every row of the conversation " +
				"list was a 20x20px target. Its hit area has been enlarged; the icon itself is unchanged.",
			Where:   "Every row of the conversation list in the left sidebar.",
			Trigger: "Revealed on hover or keyboard focus of a conversation row, as before.",
			Need: "The QA capture harness measured it at 20x20px on all 16 screens it captured " +
				"and ranked it P1: far below a usable 44x44px hit area, hurting touch and " +
				"motor-impaired users on a control reused on every row.",
			Markup: subjectAfter,
		})
		if rerr != nil {
			t.Errorf("the adjudication could not be completed, so this change was NOT argued about: %v", rerr)
		} else {
			t.Logf("\n=== ADJUDICATION ===\nRULING:  %s\nBECAUSE: %s\nAGAINST: %s\nFOR:     %s\nSIMPLER: %s",
				v.Ruling, v.Because, v.Against, v.For, v.Simpler)
			// Deliberately NOT an assertion on the ruling. The reviewer is
			// allowed to reject, and a test that failed on "reject" would be a
			// test demanding approval — which is how a gate becomes a formality.
			// What is asserted is that a ruling was reached at all.
			if strings.TrimSpace(v.Ruling) == "" {
				t.Error("no ruling was produced; silence is not consent")
			}
		}
	}
}

func tristate(b *bool) string {
	if b == nil {
		return "unknown"
	}
	return fmt.Sprintf("%v", *b)
}

func fileFromBaseline(b *Baseline, rel string) (string, bool) {
	for _, f := range b.Files {
		if SafeRelPath(f.Path) == rel {
			return f.Content, true
		}
	}
	return "", false
}
