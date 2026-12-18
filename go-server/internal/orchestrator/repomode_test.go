// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// P2-2. Repo mode has to CHANGE code that already exists, across several files,
// and end with something that still works.
//
// Most of the machinery for that was already here and already correct: the
// baseline is the bottom layer of every workspace, existingSources hands the
// coder the current contents of the files it was assigned, ProtectedRepoPaths
// keeps it out of everything else, and Baseline.Changed reports the edit rather
// than the whole rewritten file. A run that edits three implementation files in
// a real repository verified 3/3 before any of this test existed.
//
// What did not work is the file every real repository has beside the one being
// edited: its test. The coder prompt names it outright —
//
//	Tests for this task go in these files and nowhere else:
//	  internal/mathx/add_test.go
//
// — and ProtectedRepoPaths counted only the paths the ARCHITECT listed as
// assigned. The architect is told never to list test files. So add_test.go was
// "the repository's", the write was discarded with
//
//	discarded 1 write(s) to another task's files
//	internal/mathx/add_test.go belongs to task the repository — not written
//
// and the task then compiled clean and reported VERIFIED with its new test
// missing. It cannot happen on a greenfield build, because there is no existing
// test file there to protect, which is why every greenfield run looked fine.
//
// The verification below is the ledger's, made mechanical: three existing files
// edited in a real repository on disk, and the assembled result actually
// executed — every new test and every ORIGINAL test run by a real `go test`.

type repoEdit struct {
	task     string
	impl     string
	implBody string
	test     string
	testBody string
	// newTest is the name of the test function this task adds, which must be
	// observed running by the real toolchain at the end.
	newTest string
	// oldTest is the repository's own test, which must survive the edit.
	oldTest string
}

func repoEdits() []repoEdit {
	return []repoEdit{
		{
			task: "T1",
			impl: "internal/mathx/add.go",
			implBody: "package mathx\n\n// Add returns a+b.\nfunc Add(a, b int) int { return a + b }\n\n" +
				"// Sub returns a-b.\nfunc Sub(a, b int) int { return a - b }\n",
			test: "internal/mathx/add_test.go",
			testBody: "package mathx\n\nimport \"testing\"\n\n" +
				"func TestAddOriginal(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal(\"Add\")\n\t}\n}\n\n" +
				"func TestSubAdded(t *testing.T) {\n\tif Sub(3, 1) != 2 {\n\t\tt.Fatal(\"Sub\")\n\t}\n}\n",
			newTest: "TestSubAdded", oldTest: "TestAddOriginal",
		},
		{
			task: "T2",
			impl: "internal/mathx/mul.go",
			implBody: "package mathx\n\n// Mul returns a*b.\nfunc Mul(a, b int) int { return a * b }\n\n" +
				"// Square returns a*a.\nfunc Square(a int) int { return Mul(a, a) }\n",
			test: "internal/mathx/mul_test.go",
			testBody: "package mathx\n\nimport \"testing\"\n\n" +
				"func TestMulOriginal(t *testing.T) {\n\tif Mul(2, 3) != 6 {\n\t\tt.Fatal(\"Mul\")\n\t}\n}\n\n" +
				"func TestSquareAdded(t *testing.T) {\n\tif Square(4) != 16 {\n\t\tt.Fatal(\"Square\")\n\t}\n}\n",
			newTest: "TestSquareAdded", oldTest: "TestMulOriginal",
		},
		{
			task: "T3",
			impl: "internal/textx/join.go",
			implBody: "package textx\n\nimport \"strings\"\n\n// Join joins with a comma.\n" +
				"func Join(parts []string) string { return strings.Join(parts, \",\") }\n\n" +
				"// JoinWith joins with sep.\nfunc JoinWith(parts []string, sep string) string {\n" +
				"\treturn strings.Join(parts, sep)\n}\n",
			test: "internal/textx/join_test.go",
			testBody: "package textx\n\nimport \"testing\"\n\n" +
				"func TestJoinOriginal(t *testing.T) {\n\tif Join([]string{\"a\", \"b\"}) != \"a,b\" {\n\t\tt.Fatal(\"Join\")\n\t}\n}\n\n" +
				"func TestJoinWithAdded(t *testing.T) {\n\tif JoinWith([]string{\"a\", \"b\"}, \"-\") != \"a-b\" {\n\t\tt.Fatal(\"JoinWith\")\n\t}\n}\n",
			newTest: "TestJoinWithAdded", oldTest: "TestJoinOriginal",
		},
	}
}

// repoFixture writes a small but genuine Go repository to disk and returns its
// root. Two packages, each with an implementation file and its own test file,
// plus a file no task touches so the protection rule still has something to do.
func repoFixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	write := func(rel, content string) {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("go.mod", "module example.com/calc\n\ngo 1.22\n")
	write("internal/mathx/add.go", "package mathx\n\n// Add returns a+b.\nfunc Add(a, b int) int { return a + b }\n")
	write("internal/mathx/add_test.go",
		"package mathx\n\nimport \"testing\"\n\nfunc TestAddOriginal(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal(\"Add\")\n\t}\n}\n")
	write("internal/mathx/mul.go", "package mathx\n\n// Mul returns a*b.\nfunc Mul(a, b int) int { return a * b }\n")
	write("internal/mathx/mul_test.go",
		"package mathx\n\nimport \"testing\"\n\nfunc TestMulOriginal(t *testing.T) {\n\tif Mul(2, 3) != 6 {\n\t\tt.Fatal(\"Mul\")\n\t}\n}\n")
	write("internal/textx/join.go",
		"package textx\n\nimport \"strings\"\n\n// Join joins with a comma.\nfunc Join(parts []string) string { return strings.Join(parts, \",\") }\n")
	write("internal/textx/join_test.go",
		"package textx\n\nimport \"testing\"\n\nfunc TestJoinOriginal(t *testing.T) {\n\tif Join([]string{\"a\", \"b\"}) != \"a,b\" {\n\t\tt.Fatal(\"Join\")\n\t}\n}\n")
	// Untouched by the plan, and it must stay that way.
	write("internal/other/other.go", "package other\n\n// Keep is not part of any task.\nfunc Keep() string { return \"keep\" }\n")
	return root
}

func goFence(path, body string) string {
	return path + "\n" + "```go\n" + body + "```\n"
}

// TestRepoModeEditsThreeExistingFiles is the P2-2 verification, verbatim: "A
// build that edits three existing files in a real repo, verified."
func TestRepoModeEditsThreeExistingFiles(t *testing.T) {
	// P4-31: measured at 188s. See slowtest_test.go.
	realToolchainTest(t, 188*time.Second)
	if g := CompileCheck(context.Background(), "", "probe",
		goFence("probe.go", "package app\n\nfunc P() int { return 1 }\n"), nil, 90*time.Second); g.Skipped != "" {
		t.Skipf("no go toolchain, so nothing here can be compiled or run: %s", g.Skipped)
	}

	root := repoFixture(t)
	base, err := LoadBaseline(root, DefaultBaselineLimits())
	if err != nil {
		t.Fatalf("LoadBaseline: %v", err)
	}
	edits := repoEdits()

	plan := Plan{Goal: "extend three existing files", Tasks: []Task{
		{ID: "T1", Title: "add Sub", Detail: "add a Sub function beside Add",
			Files: []string{edits[0].impl}, Criteria: []Criterion{{ID: "T1-AC1", Text: "Sub returns a-b"}}},
		{ID: "T2", Title: "add Square", Detail: "add a Square function beside Mul",
			Files: []string{edits[1].impl}, Criteria: []Criterion{{ID: "T2-AC1", Text: "Square returns a*a"}}},
		{ID: "T3", Title: "add JoinWith", Detail: "add a JoinWith function beside Join",
			Files: []string{edits[2].impl}, Criteria: []Criterion{{ID: "T3-AC1", Text: "JoinWith uses sep"}}},
	}}

	// The coder does exactly what its prompt tells it to: re-emits the assigned
	// file whole with the change applied, and writes the test file the prompt
	// named. Nothing exotic — this is the ordinary, correct behaviour, and it is
	// the behaviour the run used to throw half of away.
	reply := map[string]string{}
	for _, e := range edits {
		reply[e.task] = goFence(e.impl, e.implBody) + goFence(e.test, e.testBody)
	}

	var mu sync.Mutex
	var prompts []string

	coderURL := resumeSrv(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		body := string(b)
		mu.Lock()
		prompts = append(prompts, body)
		mu.Unlock()
		resumeReply(w, reply[resumeWhichTask(body)])
	})
	verifierURL := resumeSrv(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		id := resumeWhichTask(string(b))
		if id == "" {
			id = "T1"
		}
		resumeReply(w, fmt.Sprintf(`{"criteria":[{"id":"%s-AC1","met":true,"why":"ok"}],"summary":"ok"}`, id))
	})

	reg := backend.NewRoleRegistry()
	if err := reg.Set(backend.RoleCoder, coderURL, "coder-m"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Set(backend.RoleVerifier, verifierURL, "verifier-m"); err != nil {
		t.Fatal(err)
	}

	runner, err := NewRunner(NewClient(90*time.Second), Config{
		Architect:     Endpoint{BaseURL: verifierURL, Model: "a"},
		Roles:         reg,
		VerifierVotes: 1,
		MaxAttempts:   1,
		SkipBreaker:   true,
		SkipTests:     true,
		SkipUIReview:  true,
		ScratchDir:    t.TempDir(),
		Baseline:      base,
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	var events []Event
	runner.OnEvent = func(e Event) { events = append(events, e) }

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancel()
	res := runner.RunPlan(ctx, plan, "")

	// --- the coder was actually shown what it is editing --------------------
	//
	// Checked because everything after it is meaningless otherwise: a coder that
	// cannot see the file cannot edit it, it can only replace it.
	mu.Lock()
	seen := strings.Join(prompts, "\n")
	mu.Unlock()
	if !strings.Contains(seen, "THESE FILES ALREADY EXIST") {
		t.Fatal("no coder prompt carried the existing file contents; this is not a repository build")
	}

	// --- three existing files, edited, verified -----------------------------
	if got := verifiedCount(res.Results); got != 3 {
		t.Fatalf("verified %d/3 in a repository build:\n%s", got, describeResults(res.Results))
	}

	for _, e := range edits {
		tr := findResult(t, res.Results, e.task)
		got := map[string]string{}
		for _, f := range tr.Files {
			got[f.Path] = f.Content
		}
		if _, ok := got[e.impl]; !ok {
			t.Errorf("%s did not report the existing file it was assigned (%s); reported %v",
				e.task, e.impl, keysOf(got))
		}
		// The load-bearing one. The task's own test file already existed in the
		// repository, the coder was TOLD to write it, and it must land.
		if _, ok := got[e.test]; !ok {
			t.Errorf("%s edited %s but its test file %s was dropped.\n"+
				"The coder prompt names that exact path; the write was discarded because the "+
				"repository already had a file there, and the task still reported %s. A build "+
				"that cannot update the tests beside the code it changes cannot change an "+
				"existing project.\nreported: %v",
				e.task, e.impl, e.test, tr.Status, keysOf(got))
		}
	}

	// Nothing may have been thrown away silently.
	for _, ev := range events {
		if strings.Contains(ev.Message, "discarded") {
			t.Errorf("a write was discarded during a repository build: %s | %s",
				ev.Message, strings.Join(ev.Detail, " ~ "))
		}
	}

	// --- and the assembled repository actually runs -------------------------
	//
	// Not "the badges are green": the three edits are laid over the real
	// repository, written to disk and handed to the real toolchain. An edit that
	// lands and does not work is not an edit that worked.
	dir := t.TempDir()
	ws := NewWorkspace()
	ws.Apply(base.Files)
	for _, tr := range res.Results {
		ws.Apply(tr.Files)
	}
	if _, err := Materialize(ws.AsRun(), dir); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	run := runCommand(ctx, dir, []string{"go", "test", "-v", "./..."}, 5*time.Minute)
	if !run.Passed() {
		t.Fatalf("the edited repository does not pass its own tests (exit %d):\n%s",
			run.ExitCode, run.Output)
	}
	for _, e := range edits {
		// Both directions, per file: the change arrived AND the code that was
		// already there still works. Either alone is satisfied by a rewrite.
		if !strings.Contains(run.Output, "--- PASS: "+e.newTest) {
			t.Errorf("%s never ran in the assembled repository — %s's change did not reach the "+
				"toolchain.\n%s", e.newTest, e.task, run.Output)
		}
		if !strings.Contains(run.Output, "--- PASS: "+e.oldTest) {
			t.Errorf("%s no longer runs — %s replaced the repository's file instead of editing it.\n%s",
				e.oldTest, e.task, run.Output)
		}
	}

	// The rest of the repository is untouched.
	other, err := os.ReadFile(filepath.Join(dir, "internal", "other", "other.go"))
	if err != nil || !strings.Contains(string(other), "func Keep() string") {
		t.Errorf("a file no task was assigned did not survive the build: %v", err)
	}
}

func keysOf(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
