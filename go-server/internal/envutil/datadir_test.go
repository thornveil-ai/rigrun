// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package envutil

import (
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// TestDataDirHonoursTheEnvVar is the behavioural half of P5-26.
func TestDataDirHonoursTheEnvVar(t *testing.T) {
	want := t.TempDir()
	t.Setenv(DataDirEnvVar, want)

	got, err := DataDir()
	if err != nil {
		t.Fatalf("DataDir: %v", err)
	}
	if got != want {
		t.Errorf("DataDir() = %q, want %q", got, want)
	}

	p, err := DataPath("feedback.db")
	if err != nil {
		t.Fatalf("DataPath: %v", err)
	}
	if p != filepath.Join(want, "feedback.db") {
		t.Errorf("DataPath(feedback.db) = %q, want %q", p, filepath.Join(want, "feedback.db"))
	}
}

// TestDataDirFallsBackToHome keeps the default behaviour when nothing is set.
func TestDataDirFallsBackToHome(t *testing.T) {
	t.Setenv(DataDirEnvVar, "")

	home, err := os.UserHomeDir()
	if err != nil {
		t.Skipf("no home directory in this environment: %v", err)
	}
	got, err := DataDir()
	if err != nil {
		t.Fatalf("DataDir: %v", err)
	}
	if got != filepath.Join(home, ".rigrun") {
		t.Errorf("DataDir() = %q, want %q", got, filepath.Join(home, ".rigrun"))
	}
}

// TestDataDirTrimsWhitespace — a compose file or a shell script routinely
// leaves a trailing space, and " /data" is a different directory than "/data"
// rather than an error.
func TestDataDirTrimsWhitespace(t *testing.T) {
	want := t.TempDir()
	t.Setenv(DataDirEnvVar, "  "+want+"  ")

	got, err := DataDir()
	if err != nil {
		t.Fatalf("DataDir: %v", err)
	}
	if got != want {
		t.Errorf("DataDir() = %q, want %q", got, want)
	}
}

// P0-293. The one-spelling `homeJoin` regex that used to live here is gone.
// findHomeResolutions in homeresolve_test.go replaces it: the regex found ONE
// of five spellings in an adversarial fixture and matched a construct inside a
// comment. It survives only inside TestTheOldRegexWasBlindToFourOfThem, which
// pins exactly what it could and could not see.

// knownPrivateResolvers is the REMAINDER of P5-26, written down.
//
// Each entry still answers "where does my data live?" privately instead of
// asking DataDir, so RIGRUN_DATA_DIR does not move it. They are listed rather
// than fixed because they belong to lanes another wave holds open, or because
// they are deliberately not data:
//
//	internal/security/...   AU-9 territory. The audit log in particular is
//	                        documented as NOT following RIGRUN_DATA_DIR
//	                        (docs/RUNBOOK.md), and the audit write-guard is
//	                        built around that path being fixed. Changing it is
//	                        a compliance decision, not a cleanup.
//	internal/server/...     stack.json, the PDF cache and the build WORKSPACE.
//	                        Held by another wave; see cmd/serve/main.go, which
//	                        READS stack.json and is deliberately left matching
//	                        the writer rather than half-migrated.
//	internal/cli/...        the CLI reads a HUMAN's profile by definition; a
//	                        server-scoped variable should not silently move
//	                        where "rigrun cache stats" looks.
//	                        P0-293 CORRECTION: that sentence is FALSE for
//	                        consent.go, which internal/server/consent_handlers
//	                        .go calls on POST /v1/system/consent -- it is a
//	                        server path, not a human at a terminal. It stays
//	                        listed for a DIFFERENT and better reason: the
//	                        consent RECORD is cfg.Consent inside config.toml,
//	                        which config.ConfigPathTOML resolves from the same
//	                        home, so the HMAC key and the record it signs move
//	                        together and the record verifies. Moving ONLY the
//	                        key would MANUFACTURE the failure P0-293 describes.
//	                        Pinned by TestP0293TheKeyMustFollowTheRecord in
//	                        internal/cli, which fails if config.toml ever moves.
//	internal/config/...     config.toml is input, not data, and has its own
//	                        documented cascade.
//	cmd/installer/...       installs INTO the profile; that is its job.
//	internal/testhome/...   builds the isolated home the tests run in.
//	internal/envutil/...    this file IS the resolver; it has to name the
//	                        fallback somewhere.
//
// The list may SHRINK freely. It must not grow: a new store that resolves its
// own path is the exact defect this test exists for, and adding a line here to
// silence the failure is a decision somebody has to type out on purpose.
var knownPrivateResolvers = map[string]bool{
	"cmd/installer/installer.go": true,
	"cmd/installer/main.go":      true,
	"cmd/serve/main.go":          true,
	"internal/cli/backup_cmd.go": true,
	"internal/cli/cache_cmd.go":  true,
	"internal/cli/consent.go":    true,
	"internal/cli/doctor.go":     true,
	"internal/cli/intel_cmd.go":  true,
	"internal/cli/setup.go":      true,
	"internal/cli/status.go":     true,
	// internal/config/cascade.go was here until 2026-09-14. P0-320 made
	// UserConfigPath delegate to config.ConfigPathTOML instead of resolving
	// os.UserHomeDir() itself, so the file no longer answers "where does my
	// data live?" privately -- config.go, still listed below, is now the one
	// answer. Removed rather than left: the list is the written-down
	// remainder, and a stale entry overstates the work left and hides the next
	// real one (TestTheRemainderListIsNotStale).
	"internal/config/config.go":            true,
	"internal/security/audit/event.go":     true,
	"internal/security/boundary.go":        true,
	"internal/security/encrypt.go":         true,
	"internal/security/homeperm.go":        true,
	"internal/security/incident.go":        true,
	"internal/security/integrity.go":       true,
	"internal/security/lockout.go":         true,
	"internal/security/maintenance.go":     true,
	"internal/security/mfa_store.go":       true,
	"internal/security/rulesofbehavior.go": true,
	"internal/security/training.go":        true,
	"internal/security/vulnscan.go":        true,
	"internal/server/tls.go":               true,
	"internal/envutil/datadir.go":          true,
	"internal/testhome/testhome.go":        true,
}

// TestNoStoreResolvesItsOwnDataDir is the structural half of P5-26, and the
// half that matters.
//
// The behavioural test above proves DataDir reads the variable. It cannot
// prove that the FEEDBACK STORE asks it — and "the store never asked" was the
// entire bug: a verify launch with the data dir redirected still opened
// feedback.db in Jesse's real profile, so two servers shared one file and a
// run that believed it was scratch wrote to production.
//
// A behavioural test per store would be a test per store, and the next store
// added would have neither. So the check is on the SOURCE: nothing outside the
// written-down remainder may join ".rigrun" onto a home directory. Reintroduce
// the defect anywhere — in the feedback store, or in a store that does not
// exist yet — and this fails and names the file and line.
func TestNoStoreResolvesItsOwnDataDir(t *testing.T) {
	t.Parallel()

	root := moduleRootForTest(t)

	var offenders []string
	var unparsed []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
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
		if knownPrivateResolvers[rel] {
			return nil
		}

		// P0-293: the AST detector, not the old one-spelling regex. See
		// homeresolve_test.go — the regex found 1 of 5 spellings in an
		// adversarial fixture and matched a construct inside a comment.
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		found, findErr := findHomeResolutions(path, src)
		if findErr != nil {
			// The third exit code. A file this gate cannot parse is a file it
			// has not CHECKED, and "clean" is the one answer it must not give
			// for it.
			unparsed = append(unparsed, rel+": "+findErr.Error())
			return nil
		}
		for _, f := range found {
			offenders = append(offenders, rel+":"+strconv.Itoa(f.Line)+"  ["+f.Kind+"] "+f.Text)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking the module: %v", err)
	}

	if len(unparsed) > 0 {
		sort.Strings(unparsed)
		t.Fatalf("COULD NOT CHECK %d file(s) — this gate has no verdict for them, which is not the same as clean:\n  %s",
			len(unparsed), strings.Join(unparsed, "\n  "))
	}

	sort.Strings(offenders)
	if len(offenders) > 0 {
		t.Errorf("%d place(s) resolve a RigRun data path from the home directory instead of envutil.DataDir, so RIGRUN_DATA_DIR does not move them:\n  %s\n\nThis is P5-26: the feedback store did exactly this, and a verify launch with the data dir redirected wrote feedback.db into the real profile. Use envutil.DataDir / envutil.DataPath.",
			len(offenders), strings.Join(offenders, "\n  "))
	}
}

// TestTheRemainderListIsNotStale keeps the allowlist honest in the other
// direction: an entry that no longer resolves privately must be deleted, so the
// list always states the true remaining scope of P5-26 rather than a historical
// one.
func TestTheRemainderListIsNotStale(t *testing.T) {
	t.Parallel()

	root := moduleRootForTest(t)
	var stale []string
	for rel := range knownPrivateResolvers {
		blob, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			stale = append(stale, rel+" (no longer exists)")
			continue
		}
		found, findErr := findHomeResolutions(filepath.Join(root, filepath.FromSlash(rel)), blob)
		if findErr != nil {
			stale = append(stale, rel+" (COULD NOT CHECK: "+findErr.Error()+")")
			continue
		}
		if len(found) == 0 {
			stale = append(stale, rel+" (no longer resolves privately)")
		}
	}
	sort.Strings(stale)
	if len(stale) > 0 {
		t.Errorf("knownPrivateResolvers lists %d entry/entries that are no longer offenders:\n  %s\n\nDelete them. The list is the written-down remainder of P5-26; a stale entry overstates the work left and hides the next real one.",
			len(stale), strings.Join(stale, "\n  "))
	}
}

// moduleRootForTest walks up from this source file to the directory holding
// go.mod. Derived from the compiled-in path rather than the working directory,
// which "go test" sets to the package under test.
func moduleRootForTest(t *testing.T) string {
	t.Helper()
	_, self, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	dir := filepath.Dir(self)
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("no go.mod above %s", filepath.Dir(self))
		}
		dir = parent
	}
}
