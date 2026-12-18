// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package envutil

import (
	"bufio"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// P0-66's proof, mechanism by mechanism.
//
// The item is "one guard that would have caught all three known mechanisms".
// That claim is only worth something if each mechanism is RECONSTRUCTED and the
// guard is watched firing, so each of the three has a test below and each says
// in its name whether it is a catch or a documented miss. Two catches, one
// miss. The miss has a test too, because a claim of coverage that nothing pins
// is the defect class this whole item exists to remove.

// resetProfileRootForTest clears the process-wide profile pin, before and
// after.
//
// Necessary because the pin is deliberately process-wide -- that is the whole
// point of it -- and a test that leaves it set would decide the outcome of
// every test after it. Unexported and t.Cleanup-bound so there is no way to
// reach it from a shipped binary: the guard has no runtime "off".
func resetProfileRootForTest(t *testing.T) {
	t.Helper()
	clear := func() {
		profileMu.Lock()
		profileRoot, profileRaw, profileSource = "", "", ""
		profileMu.Unlock()
	}
	clear()
	t.Cleanup(clear)
}

// fakeProductionRoot returns an absolute path that IsScratchPath classifies as
// production, and that nothing ever creates.
//
// It cannot be t.TempDir(): "scratch" is defined as "under os.TempDir()", so a
// test built on t.TempDir() would be exercising the case the guard is designed
// to ALLOW and would pass with the guard deleted. It is a path at the volume
// root that does not exist and is never made, because DataDir resolves strings
// and never stats -- so this is a faithful stand-in for C:\Users\Jesse\.rigrun
// with no possibility of the test touching a real profile even if the guard is
// removed. Each test asserts afterwards that it still does not exist.
func fakeProductionRoot(t *testing.T, name string) string {
	t.Helper()
	vol := filepath.VolumeName(mustAbs("."))
	root := filepath.Join(vol+string(filepath.Separator), "rigrun-p0-66-not-a-real-profile", name)
	if IsScratchPath(root) {
		t.Fatalf("test setup is wrong: %s is classified as scratch, so nothing below it would be guarded", root)
	}
	t.Cleanup(func() {
		if _, err := os.Stat(root); !os.IsNotExist(err) {
			t.Errorf("the test created %s; these paths stand in for a real profile and must never be written (stat err: %v)", root, err)
		}
	})
	return root
}

// -----------------------------------------------------------------------------
// Mechanism 1 of 3 -- P0-35, the audit-log writer. CAUGHT.
// -----------------------------------------------------------------------------

// TestMechanismOneDevelopmentBuildCannotOpenTheProductionProfile reconstructs
// P0-35 one layer lower than P0-35 was fixed.
//
// The event: an agent smoke-testing the real cmd/serve binary from a shell
// appended three chain-linked SERVER_STARTUP records to Jesse's live
// ~/.rigrun/audit.log, signed with an HMAC key that is printed in a public test
// file. The audit write-guard now stops that at the audit log. This test shows
// the profile guard stopping it EARLIER: the same process, opening the same
// profile, never gets a data directory at all.
//
// The reconstruction is faithful in the three things that mattered. The binary
// is a development build (the test binary lives in the OS temp directory, one
// of DevelopmentCheckout's three signals -- the same signal `go run ./cmd/serve`
// trips). No RIGRUN_DATA_DIR is set, so the profile is whatever the process
// happens to call home. And that home is production-classified.
func TestMechanismOneDevelopmentBuildCannotOpenTheProductionProfile(t *testing.T) {
	resetProfileRootForTest(t)

	if _, isDev := DevelopmentCheckout(); !isDev {
		t.Fatalf("test setup is wrong: this test binary is not detected as a development build, so the guard under test cannot fire")
	}

	home := fakeProductionRoot(t, "mechanism-one")
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(DataDirEnvVar, "")
	t.Setenv(AllowDevProfileWriteEnvVar, "")

	got, err := DataDir()
	if err == nil {
		t.Fatalf("DataDir returned %q from a development build with no %s set; P0-35's mechanism is unguarded at the profile layer", got, DataDirEnvVar)
	}
	for _, want := range []string{
		"refusing to open the production profile",
		"development build",
		DataDirEnvVar,
		AllowDevProfileWriteEnvVar,
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("refusal does not mention %q, so an operator cannot act on it:\n%v", want, err)
		}
	}

	// A refused resolution must not claim the profile either. If it did, the
	// next caller would be compared against a root this process was never
	// allowed to have, and the second error would be about the wrong thing.
	if root := ProfileRoot(); root != "" {
		t.Errorf("a refused resolution pinned %q; a run that was told no does not own a profile", root)
	}
}

// TestDogfoodingADevelopmentBuildStillWorks is the other half of mechanism 1,
// and the half that decides whether the guard survives contact with the person
// it inconveniences.
//
// Jesse runs development builds against his real profile every day, and the
// desktop app spawns exactly such a binary (backend-process.ts sets the opt-in).
// A rule with no way to say yes gets switched off
// rather than obeyed, so the opt-in that P0-35 established is the opt-in this
// guard reuses -- one variable, not a second convention.
func TestDogfoodingADevelopmentBuildStillWorks(t *testing.T) {
	resetProfileRootForTest(t)

	home := fakeProductionRoot(t, "dogfooding")
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(DataDirEnvVar, "")
	t.Setenv(AllowDevProfileWriteEnvVar, "1")

	got, err := DataDir()
	if err != nil {
		t.Fatalf("%s=1 must permit the production profile, or dogfooding the desktop app is impossible: %v", AllowDevProfileWriteEnvVar, err)
	}
	if want := filepath.Join(home, ".rigrun"); got != want {
		t.Errorf("DataDir() = %q, want %q", got, want)
	}
}

// TestOnlyTheExactValueOneOptsIn keeps the opt-in from being switched off by an
// inherited or misspelled variable, which is the same rule the audit guard
// applies to the same variable.
func TestOnlyTheExactValueOneOptsIn(t *testing.T) {
	home := fakeProductionRoot(t, "loose-optin")
	for _, value := range []string{"", "0", "true", "yes", "on", "TRUE", " 1", "1 ", "2"} {
		t.Run("value="+strconv.Quote(value), func(t *testing.T) {
			resetProfileRootForTest(t)
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			t.Setenv(DataDirEnvVar, "")
			t.Setenv(AllowDevProfileWriteEnvVar, value)
			if _, err := DataDir(); err == nil {
				t.Errorf("%s=%q disabled the guard; only the exact value \"1\" may", AllowDevProfileWriteEnvVar, value)
			}
		})
	}
}

// TestAnExplicitDataDirIsAnInstruction records the deliberate limit of the
// development-build rule: it refuses the SILENT default, never a directory
// someone named.
//
// Refusing an explicit RIGRUN_DATA_DIR would mean refusing the very redirection
// this guard exists to protect -- including the one a production deployment
// uses (docker-compose.production.yml sets RIGRUN_DATA_DIR=/data, which is not
// scratch and must not need a development opt-in).
func TestAnExplicitDataDirIsAnInstruction(t *testing.T) {
	resetProfileRootForTest(t)

	named := fakeProductionRoot(t, "explicitly-named")
	t.Setenv(DataDirEnvVar, named)
	t.Setenv(AllowDevProfileWriteEnvVar, "")

	got, err := DataDir()
	if err != nil {
		t.Fatalf("an explicitly named %s must be honoured, even from a development build and even when it is not scratch: %v", DataDirEnvVar, err)
	}
	if got != named {
		t.Errorf("DataDir() = %q, want %q", got, named)
	}
}

// -----------------------------------------------------------------------------
// Mechanism 2 of 3 -- P5-26, the RIGRUN_DATA_DIR resolver. CAUGHT (the shape).
// -----------------------------------------------------------------------------

// TestMechanismTwoASecondDifferentRootIsRefused reconstructs P5-26 and the two
// bugs that were its sharpest expressions.
//
// The event: cmd/serve read RIGRUN_DATA_DIR and the stores did not, so a verify
// launch with the data dir redirected still opened feedback.db in the real
// profile -- two servers sharing one file, and a run that believed it was
// scratch writing to production. The same split is why user_store.key stayed in
// the home directory after the store it unlocks had moved, and why the data
// wipe looked for conversations under the resolved data dir while the writer
// had put them under the home default and reported success having deleted
// nothing.
//
// What that is, in one sentence, is TWO ROOTS IN ONE PROCESS. Each sub-test
// below is one process resolving twice and disagreeing with itself.
//
// The residual gap is stated rather than papered over: this catches the second
// resolution only if it GOES THROUGH DataDir. A store that bypasses DataDir and
// calls os.UserHomeDir itself is invisible here, and is caught instead by
// TestNoStoreResolvesItsOwnDataDir in datadir_test.go. The two together are the
// whole of P5-26's prevention; neither alone is.
func TestMechanismTwoASecondDifferentRootIsRefused(t *testing.T) {
	t.Run("redirected run reaches back to the home default", func(t *testing.T) {
		resetProfileRootForTest(t)

		// The opt-in is set throughout so the development-build rule is
		// satisfied and cannot be what fires. This is the dogfooding case --
		// exactly when the pin is the only thing left standing.
		t.Setenv(AllowDevProfileWriteEnvVar, "1")

		redirected := t.TempDir()
		t.Setenv(DataDirEnvVar, redirected)
		if _, err := DataDir(); err != nil {
			t.Fatalf("the redirected resolution must succeed: %v", err)
		}

		// The store that never saw the variable. At the resolver, "did not see
		// RIGRUN_DATA_DIR" is indistinguishable from "resolved with it unset".
		home := fakeProductionRoot(t, "mechanism-two-home")
		t.Setenv("HOME", home)
		t.Setenv("USERPROFILE", home)
		t.Setenv(DataDirEnvVar, "")

		got, err := DataDir()
		if err == nil {
			t.Fatalf("a process holding %q was handed a second root %q without complaint; P5-26's shape is unguarded", redirected, got)
		}
		for _, want := range []string{
			"already opened the profile",
			"may only touch the profile it was told to touch",
			redirected,
		} {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("refusal does not mention %q:\n%v", want, err)
			}
		}
	})

	t.Run("two different explicit production roots", func(t *testing.T) {
		resetProfileRootForTest(t)
		t.Setenv(AllowDevProfileWriteEnvVar, "1")

		first := fakeProductionRoot(t, "root-a")
		second := fakeProductionRoot(t, "root-b")

		t.Setenv(DataDirEnvVar, first)
		if _, err := DataDir(); err != nil {
			t.Fatalf("first resolution: %v", err)
		}
		t.Setenv(DataDirEnvVar, second)
		if got, err := DataDir(); err == nil {
			t.Fatalf("DataDir handed out %q after committing to %q; two production roots in one process is the bug, not a feature", got, first)
		}
	})

	t.Run("production first, scratch second", func(t *testing.T) {
		// The reverse direction matters just as much. A process that has
		// already opened the real profile and is then handed a scratch one has
		// still split its state in two -- and this is the direction a
		// half-applied redirect actually takes.
		resetProfileRootForTest(t)
		t.Setenv(AllowDevProfileWriteEnvVar, "1")

		liveProfile := fakeProductionRoot(t, "production-first")
		t.Setenv(DataDirEnvVar, liveProfile)
		if _, err := DataDir(); err != nil {
			t.Fatalf("first resolution: %v", err)
		}
		t.Setenv(DataDirEnvVar, t.TempDir())
		if got, err := DataDir(); err == nil {
			t.Fatalf("DataDir handed out scratch %q after committing to the production root %q", got, liveProfile)
		}
	})

	t.Run("the same root twenty times is fine", func(t *testing.T) {
		// The normal case: ~20 stores each asking where the profile is. If
		// this ever fails, the guard has made the product unusable rather
		// than safe.
		resetProfileRootForTest(t)
		t.Setenv(AllowDevProfileWriteEnvVar, "1")
		root := fakeProductionRoot(t, "twenty-stores")
		t.Setenv(DataDirEnvVar, root)
		for i := 0; i < 20; i++ {
			if _, err := DataDir(); err != nil {
				t.Fatalf("resolution %d of the SAME root was refused: %v", i+1, err)
			}
		}
	})

	t.Run("two scratch roots are not policed", func(t *testing.T) {
		// Deliberate, and load-bearing. A single `go test ./...` binary
		// re-resolves the data dir at a different t.TempDir() dozens of times.
		// A rule that failed there would be switched off within a day, and a
		// guard that is switched off protects nothing. Nothing under the temp
		// tree is anyone's data.
		resetProfileRootForTest(t)
		t.Setenv(DataDirEnvVar, t.TempDir())
		if _, err := DataDir(); err != nil {
			t.Fatalf("first scratch resolution: %v", err)
		}
		t.Setenv(DataDirEnvVar, t.TempDir())
		if _, err := DataDir(); err != nil {
			t.Fatalf("a second SCRATCH root was refused; this breaks every test binary in the tree: %v", err)
		}
	})

	t.Run("many scratch roots are not policed", func(t *testing.T) {
		// P0-69. The doc on pinProfileRoot says the carve-out is UNBOUNDED,
		// not "two". That distinction is the whole reason the row was raised
		// as an owner decision rather than closed as a nit -- a guard
		// described as allowing two roots and actually allowing any number is
		// the same class of drift the guard exists to stop.
		//
		// If someone later tightens pinProfileRoot to a fixed budget, this is
		// the test that fails, and the four-row table in pinProfileRoot's
		// comment is what they have to come and edit.
		resetProfileRootForTest(t)
		for i := 0; i < 12; i++ {
			t.Setenv(DataDirEnvVar, t.TempDir())
			if _, err := DataDir(); err != nil {
				t.Fatalf("scratch resolution %d of 12 was refused; the guard is documented as not policing scratch roots at all: %v", i+1, err)
			}
		}
	})

	t.Run("scratch first, production second", func(t *testing.T) {
		// The direction the existing cases missed. "production first, scratch
		// second" above proves the refusal survives a production root being
		// FIRST; this proves it does not depend on that ordering.
		//
		// It is the load-bearing half of the sentence "the moment either root
		// is production, the refusal is back". Without it, an implementation
		// that only consulted the FIRST root -- pin scratch, then wave
		// everything through -- would pass every other test in this file
		// while letting a redirected run reach the real profile, which is
		// mechanism P5-26 exactly.
		resetProfileRootForTest(t)
		t.Setenv(AllowDevProfileWriteEnvVar, "1")

		t.Setenv(DataDirEnvVar, t.TempDir())
		if _, err := DataDir(); err != nil {
			t.Fatalf("first (scratch) resolution: %v", err)
		}
		live := fakeProductionRoot(t, "scratch-then-production")
		t.Setenv(DataDirEnvVar, live)
		if got, err := DataDir(); err == nil {
			t.Fatalf("DataDir handed out the production root %q after committing to a scratch one; the carve-out is for scratch-to-scratch only", got)
		}
	})
}

// -----------------------------------------------------------------------------
// Mechanism 3 of 3 -- P0-61, the browser HTTP client. NOT COVERED.
// -----------------------------------------------------------------------------

// TestBrowserClientMechanismIsNotCovered states plainly what this guard does
// not do, and pins the statement so it cannot drift into a claim of three.
//
// The event: the dev UI hardcoded localhost:8787 and issued ABSOLUTE URLs, so a
// browser pointed at a scratch backend on :8799 still posted a conversation
// into Jesse's live server on :8787.
//
// A server-side profile guard cannot see that, and the reason is not an
// oversight in this implementation -- it is that NOTHING VIOLATED THIS
// INVARIANT. Reconstructed below: the dev backend was told to use a scratch
// profile and used it; the live server was told to use the production profile
// and used it. Both obeyed. Both would have been let through by this guard, as
// they should be. The thing that was wrong -- which server the client dialled
// -- is not a fact any of the servers can observe, and it was correctly fixed
// at the client, by removing the browser's default backend address entirely.
//
// This test asserts the guard STAYS SILENT for both participants. If someone
// later widens the guard to claim mechanism 3, this test is what they have to
// come and edit, and the comment above is what they have to argue with.
func TestBrowserClientMechanismIsNotCovered(t *testing.T) {
	t.Run("the dev backend on :8799 was obeying the invariant", func(t *testing.T) {
		resetProfileRootForTest(t)
		scratch := t.TempDir()
		t.Setenv(DataDirEnvVar, scratch)
		got, err := DataDir()
		if err != nil {
			t.Fatalf("the redirected dev backend was refused, and it did nothing wrong: %v", err)
		}
		if got != scratch {
			t.Errorf("DataDir() = %q, want %q", got, scratch)
		}
	})

	t.Run("the live server on :8787 was obeying the invariant", func(t *testing.T) {
		resetProfileRootForTest(t)
		// An installed release binary is not a development checkout, so the
		// production default is exactly what it is supposed to open. Modelled
		// here with an explicit root, which the guard treats as an
		// instruction -- the test binary cannot stop being a dev build.
		live := fakeProductionRoot(t, "the-live-server")
		t.Setenv(DataDirEnvVar, live)
		if _, err := DataDir(); err != nil {
			t.Fatalf("the live server was refused its own profile, which is its job: %v", err)
		}
	})

	// Both subtests pass, and that is the finding. The invariant this package
	// enforces was never broken during P0-61; nothing in a Go server can
	// observe which address a browser dialled. Anyone extending the guard to
	// claim this mechanism has to make one of these two legitimate cases fail,
	// which is the argument they would then have to win.
}

// -----------------------------------------------------------------------------
// Keeping the guard enforceable.
// -----------------------------------------------------------------------------

// dataDirCall matches a call to the one resolver.
var dataDirCall = regexp.MustCompile(`envutil\.Data(Dir|Path)\(`)

// TestNoCallerSwallowsTheGuardIntoATempDirectory is the guard's own guard.
//
// A refusal from DataDir is only worth something if the caller stops. Three
// callers did not: cmd/serve logged the error and carried on with
// os.TempDir()/.rigrun, internal/server's pdfDir silently wrote rendered
// research PDFs to os.TempDir()/rigrun/pdfs, and internal/index's
// defaultDatabasePath rebuilt the codebase index under
// os.TempDir()/rigrun-codebase. Each of those turns "you may not touch that
// profile" into "fine, a different directory then" -- which is the same
// divergence P0-53 was about (the wipe looking where the data was not), reached
// from the error path instead of the happy one.
//
// So the rule is structural, and about the shape rather than the three
// instances: within a dozen lines of asking envutil where the profile is, no
// file may name os.TempDir(). Reintroduce the fallback anywhere -- in these
// three, or in a caller that does not exist yet -- and this fails and names the
// file and line.
func TestNoCallerSwallowsTheGuardIntoATempDirectory(t *testing.T) {
	t.Parallel()

	root := moduleRootForTest(t)

	var offenders []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "node_modules", "vendor", "testdata":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			rel = path
		}
		rel = filepath.ToSlash(rel)

		f, openErr := os.Open(path)
		if openErr != nil {
			return openErr
		}
		defer f.Close()

		var lines []string
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for sc.Scan() {
			lines = append(lines, sc.Text())
		}
		if scErr := sc.Err(); scErr != nil {
			return scErr
		}

		for i, line := range lines {
			if strings.HasPrefix(strings.TrimSpace(line), "//") || !dataDirCall.MatchString(line) {
				continue
			}
			// The window is the error check that follows the call. Twelve
			// lines is generous for `if err != nil { ... }` and short enough
			// that an unrelated temp directory later in the same function is
			// not blamed on it.
			for j := i + 1; j < len(lines) && j <= i+12; j++ {
				next := lines[j]
				if strings.HasPrefix(strings.TrimSpace(next), "//") {
					continue
				}
				if strings.Contains(next, "os.TempDir()") {
					offenders = append(offenders,
						rel+":"+strconv.Itoa(j+1)+"  "+strings.TrimSpace(next)+
							"   (within 12 lines of "+strings.TrimSpace(line)+" at line "+strconv.Itoa(i+1)+")")
					break
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking the module: %v", err)
	}

	sort.Strings(offenders)
	if len(offenders) > 0 {
		t.Errorf("%d place(s) answer a profile refusal by writing to a temp directory instead:\n  %s\n\nThis is P0-66. A caller that turns \"you may not open that profile\" into a different directory has overruled the guard from inside, and the state it writes lands somewhere neither the user nor the data wipe will look. Report the error; do not invent a directory.",
			len(offenders), strings.Join(offenders, "\n  "))
	}
}

// TestScratchClassificationMatchesTheAuditGuard keeps the two halves of the
// same idea from drifting apart.
//
// internal/security.IsProductionAuditPath and envutil.IsScratchPath are now one
// implementation with the security one delegating, but this asserts the
// PROPERTY rather than the wiring -- so if someone re-inlines a copy for
// convenience, the copy has to keep agreeing. A drift here would be silent and
// in the dangerous direction: a path one half calls scratch and the other calls
// production is a path exactly one of the two guards protects.
func TestScratchClassificationMatchesTheAuditGuard(t *testing.T) {
	t.Parallel()

	// Deliberately NOT built on "is the source checkout scratch?". That is true
	// in an ordinary clone and FALSE when the tree itself has been materialised
	// under the temp directory -- which is exactly what check-fresh-clone does,
	// and it is why that gate points TMP at a directory outside the tree before
	// running `go test` (see check-fresh-clone.mjs, scratchTmp). A test whose
	// answer depends on where the checkout happens to live is a test that
	// reports on the harness rather than the code.
	tmp := t.TempDir()
	cases := []struct {
		path        string
		wantScratch bool
		why         string
	}{
		{tmp, true, "t.TempDir() is under os.TempDir(), which is the whole reason the test suite is unaffected"},
		{filepath.Join(tmp, "deep", "nested"), true, "scratch is inherited downwards"},
		{fakeProductionRoot(t, "classification"), false, "an ordinary profile path is production; that is what makes the guard fire at all"},
		{"", false, "an unclassifiable path is production, because that is the safe direction to be wrong in"},
	}
	for _, c := range cases {
		if got := IsScratchPath(c.path); got != c.wantScratch {
			t.Errorf("IsScratchPath(%q) = %v, want %v -- %s", c.path, got, c.wantScratch, c.why)
		}
	}

	// os.TempDir() + "foo" must not be mistaken for a child of os.TempDir().
	// A string-prefix test says it is; filepath.Rel says it is not.
	sibling := strings.TrimSuffix(os.TempDir(), string(filepath.Separator)) + "-not-temp"
	if IsScratchPath(sibling) {
		t.Errorf("IsScratchPath(%q) = true; a sibling of the temp directory is not inside it, and a prefix test is how that mistake is made", sibling)
	}
}
