// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// seedDataDir points RIGRUN_DATA_DIR at a scratch directory and fills it with
// one recognisable file per manifest entry.
//
// NEVER the real profile. testhome already redirects HOME for this package, and
// this additionally sets RIGRUN_DATA_DIR, so both answers DataDir can give are
// inside t.TempDir(). These tests securely delete whatever they are pointed at;
// getting the redirection wrong here would wipe the developer's chat history.
//
// t.Setenv means these tests cannot be parallel. That is the right trade for a
// test whose failure mode is destroying production data.
func seedDataDir(t *testing.T) string {
	t.Helper()

	dir := t.TempDir()
	t.Setenv(envutil.DataDirEnvVar, dir)

	got, err := envutil.DataDir()
	if err != nil {
		t.Fatalf("resolving the seeded data dir: %v", err)
	}
	if got != dir {
		t.Fatalf("the sanitizer would run against %s, not the scratch dir %s; refusing to continue", got, dir)
	}

	for _, e := range wipeManifest {
		path := filepath.Join(dir, filepath.FromSlash(e.Name))
		if e.IsDir {
			if err := os.MkdirAll(filepath.Join(path, "nested"), 0o700); err != nil {
				t.Fatalf("seeding %s: %v", e.Name, err)
			}
			// Two files at two depths: a wipe that removes only the top level
			// of a store would otherwise pass.
			writeSeed(t, filepath.Join(path, "entry.json"), e.Name)
			writeSeed(t, filepath.Join(path, "nested", "entry.json"), e.Name)
			continue
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatalf("seeding %s: %v", e.Name, err)
		}
		writeSeed(t, path, e.Name)
	}

	return dir
}

func writeSeed(t *testing.T, path, marker string) {
	t.Helper()
	body := "SEEDED-USER-CONTENT for " + marker + "\n"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("writing seed %s: %v", path, err)
	}
}

// TestSanitizeAllRemovesEveryStoreItClaimsTo is the test that would have caught
// P0-53.
//
// The old wipe deleted conversations/, cache.json and two session files. Seed
// the data directory the way a real machine has it, run the control, and the
// encrypted chat store is still sitting there -- along with feedback.db,
// memory/, projects/, skills/, prompt-templates/ and the backups directory
// holding a copy of all of it. The control returned nil and the CLI printed
// "All data sanitized".
//
// So the assertion is not "conversations is gone". It is "every entry the
// manifest marks as content is gone, and every entry it marks as kept is still
// there", checked against the same table the confirmation prompt prints.
func TestSanitizeAllRemovesEveryStoreItClaimsTo(t *testing.T) {
	dir := seedDataDir(t)

	// A store nobody has heard of. The wipe must not touch it -- deleting
	// unrecognised files out of a directory RigRun does not exclusively own is
	// the opposite failure -- and TestWipeManifestNamesEveryDataDirEntry is
	// what stops such a store existing in the first place.
	unknown := filepath.Join(dir, "some-other-programs-data")
	if err := os.MkdirAll(unknown, 0o700); err != nil {
		t.Fatalf("seeding the unknown entry: %v", err)
	}
	writeSeed(t, filepath.Join(unknown, "keep-me.json"), "unknown")

	if err := NewDataSanitizer().SanitizeAll(); err != nil {
		t.Fatalf("SanitizeAll reported errors: %v", err)
	}

	var leftBehind []string
	var wronglyRemoved []string

	for _, e := range wipeManifest {
		path := filepath.Join(dir, filepath.FromSlash(e.Name))
		_, err := os.Lstat(path)
		exists := err == nil

		switch {
		case e.Wiped && exists:
			leftBehind = append(leftBehind, e.Name+"  ("+e.Writer+")")
		case !e.Wiped && !exists:
			wronglyRemoved = append(wronglyRemoved, e.Name+"  -- "+e.Reason)
		}
	}

	sort.Strings(leftBehind)
	sort.Strings(wronglyRemoved)

	if len(leftBehind) > 0 {
		t.Errorf("the data wipe reported success and left %d store(s) on disk:\n  %s\n\nThis is P0-53: the wipe covered conversations/, cache.json and two session\nfiles while chat/ -- the encrypted store the desktop actually writes -- and\nsix others survived. A wipe that finds nothing looks exactly like a wipe that\nworked, which is why this is a test and not a code review.",
			len(leftBehind), strings.Join(leftBehind, "\n  "))
	}

	if len(wronglyRemoved) > 0 {
		t.Errorf("the data wipe removed %d entry/entries the manifest says it keeps:\n  %s\n\nRemoving something the user did not expect to lose is the worse of the two\nfailures. If the decision changed, change the manifest entry and its reason --\nthe confirmation prompt is generated from that table and must not lie either way.",
			len(wronglyRemoved), strings.Join(wronglyRemoved, "\n  "))
	}

	if _, err := os.Stat(filepath.Join(unknown, "keep-me.json")); err != nil {
		t.Errorf("the wipe deleted an entry the manifest does not name (%v); it must touch only what it says it touches", err)
	}
}

// TestSpillageResponseHasTheSameCoverageAsSanitizeAll checks the IR-9 path.
//
// The spillage response used to call the same three narrow functions, so a
// response to a CONFIRMED spillage left the encrypted chat store -- the store
// the spilled text is most likely to be in -- untouched. It is the one caller
// where partial coverage is not merely dishonest.
func TestSpillageResponseHasTheSameCoverageAsSanitizeAll(t *testing.T) {
	dir := seedDataDir(t)

	if err := NewDataSanitizer().SpillageResponse(); err != nil {
		t.Fatalf("SpillageResponse reported errors: %v", err)
	}

	var survivors []string
	for _, e := range WipedEntries() {
		if _, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(e.Name))); err == nil {
			survivors = append(survivors, e.Name)
		}
	}
	sort.Strings(survivors)

	if len(survivors) > 0 {
		t.Errorf("the IR-9 spillage response left %d store(s) holding user content:\n  %s\n\nA spillage response with narrower coverage than the ordinary wipe is the\nworst version of this defect: it is invoked precisely when the data on disk is\nknown to be classified.", len(survivors), strings.Join(survivors, "\n  "))
	}
}

// dataDirLiteral finds the entry names stores actually resolve:
// envutil.DataPath("x", ...) and filepath.Join(dataDir, "x", ...).
var dataDirLiteral = regexp.MustCompile(`(?:envutil\.DataPath\(|filepath\.Join\(dataDir,\s*)"([^"]+)"`)

// TestWipeManifestNamesEveryDataDirEntry is the structural gate, and the half
// that keeps the fix from decaying.
//
// A behavioural test can only check the stores it knows about, and "the list
// did not know about chat/" WAS the bug. So the check is on the source: every
// literal a store resolves under the data directory -- envutil.DataPath("x") or
// filepath.Join(dataDir, "x"), which after Wave 24C is how all of them resolve
// -- must appear in the manifest, marked wiped or kept, with a reason.
//
// Add a store tomorrow and this fails and names it. Somebody then has to type
// out whether a data wipe removes it, which is the decision that was never made
// for chat/, feedback.db, memory/, projects/, skills/ or prompt-templates/.
func TestWipeManifestNamesEveryDataDirEntry(t *testing.T) {
	root, err := moduleRoot()
	if err != nil {
		t.Skipf("module root not reachable from the test working directory: %v", err)
	}

	named := map[string]bool{}
	for _, e := range wipeManifest {
		named[e.Name] = true
	}

	// Where each unnamed literal was found, so the failure is actionable.
	found := map[string][]string{}

	walkErr := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "node_modules", "vendor", "testdata":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		blob, readErr := os.ReadFile(path)
		if readErr != nil {
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			rel = path
		}
		rel = filepath.ToSlash(rel)

		for _, m := range dataDirLiteral.FindAllStringSubmatch(string(blob), -1) {
			literal := m[1]
			if named[literal] {
				continue
			}
			found[literal] = append(found[literal], rel)
		}
		return nil
	})
	if walkErr != nil {
		t.Fatalf("walking the module: %v", walkErr)
	}

	if len(found) == 0 {
		return
	}

	var lines []string
	for literal, files := range found {
		sort.Strings(files)
		lines = append(lines, literal+"  written by "+strings.Join(files, ", "))
	}
	sort.Strings(lines)

	t.Errorf("%d store(s) resolve a path under the data directory that the wipe manifest does not name:\n  %s\n\nEvery entry under the data directory must be listed in wipe_manifest.go as\neither wiped (it holds user content) or kept (with the reason it is kept). An\nunnamed store is not wiped and not documented, which is exactly what P0-53 was:\nchat/ was resolved by internal/chat/store.go and appeared nowhere in the\nsanitizer, so \"sanitize --all\" printed success having deleted none of it.",
		len(found), strings.Join(lines, "\n  "))
}

// TestEveryWipedNameIsOneSomethingActuallyWrites is the mirror check, in the
// same spirit as TestEverySweptSecretNameIsOneSomethingActuallyWrites for the
// permission sweep.
//
// A manifest entry that no writer produces never matches a real path. The wipe
// skips absent entries by design, so a misspelling does not error and does not
// warn -- it just quietly covers nothing while the table looks complete. That
// is the same invisible failure the manifest exists to end, one level up.
func TestEveryWipedNameIsOneSomethingActuallyWrites(t *testing.T) {
	root, err := moduleRoot()
	if err != nil {
		t.Skipf("module root not reachable from the test working directory: %v", err)
	}

	// Names composed at runtime never appear whole in source, so match the
	// fragment that produces them rather than weakening the check for the rest.
	composed := map[string][]string{
		"feedback.db-wal":          {`"feedback.db"`},
		"feedback.db-shm":          {`"feedback.db"`},
		"master.key.salt":          {`"master.key"`, `".salt"`},
		"login_history.json.key":   {`LoginHistoryFile`},
		"lockout_state.json.key":   {`LockoutStateFile`},
		"checksums.json":           {`DefaultChecksumFile`},
		".audit_hmac_key":          {`HMACKeyFileName`},
		".audit_retired_keys.json": {`RetiredAuditKeysFileName`},
		".baseline_key":            {`BaselineKeyFile`},
		"rules.json":               {`RulesFileName`},
		"backups":                  {`BackupDirName`},
		"prompt-templates":         {`promptTemplateDirName`},
	}

	for _, e := range wipeManifest {
		needles := []string{`"` + e.Name + `"`}
		if frags, ok := composed[e.Name]; ok {
			needles = frags
		}
		for _, needle := range needles {
			ok, err := sourceContains(root, needle)
			if err != nil {
				t.Fatalf("scanning source for %s: %v", needle, err)
			}
			if !ok {
				t.Errorf("the wipe manifest names %q (writer recorded as %s) but no source file contains %s; that entry matches nothing and covers nothing",
					e.Name, e.Writer, needle)
			}
		}
	}
}

// TestEveryManifestEntryStatesAReason keeps the "or the control names precisely
// what it does and does not cover" half of the acceptance honest.
//
// A kept entry without a reason is a coverage gap wearing a label. The point of
// writing the exclusions down is that each one had to be argued; an empty
// Reason means it was not.
func TestEveryManifestEntryStatesAReason(t *testing.T) {
	seen := map[string]bool{}
	for _, e := range wipeManifest {
		if e.Name == "" {
			t.Error("a manifest entry has no name")
			continue
		}
		if seen[e.Name] {
			t.Errorf("%q appears twice in the wipe manifest; two rows can disagree about whether it is wiped", e.Name)
		}
		seen[e.Name] = true

		if strings.TrimSpace(e.Writer) == "" {
			t.Errorf("%q names no writer, so nothing ties the entry to code that creates it", e.Name)
		}
		if len(strings.TrimSpace(e.Reason)) < 40 {
			t.Errorf("%q states no real reason (%q); a kept entry without an argument is an undocumented gap, and a wiped entry without one cannot be reviewed", e.Name, e.Reason)
		}
		if !e.Wiped && !strings.HasPrefix(e.Reason, "KEPT.") {
			t.Errorf("%q is not wiped but its reason does not start with \"KEPT.\"; the exclusions must read as exclusions in the generated summary", e.Name)
		}
	}
}

// TestWipeCoverageSummaryNamesBothSides checks the text the user consents to.
//
// The confirmation prompt used to read "All cache data / All session data / All
// saved conversations" while the code deleted none of the chat store -- the
// consent step of the control was describing a different control. The summary
// is generated from the manifest, so this asserts the generation, not the
// wording: every entry appears, and the kept side is not silently empty.
func TestWipeCoverageSummaryNamesBothSides(t *testing.T) {
	summary := WipeCoverageSummary()

	if len(KeptEntries()) == 0 {
		t.Fatal("the manifest excludes nothing, so the summary's exclusion list is vacuous")
	}

	for _, e := range wipeManifest {
		if !strings.Contains(summary, e.Name) {
			t.Errorf("the confirmation summary never mentions %q; the user is consenting to a description of a different wipe", e.Name)
		}
	}

	if !strings.Contains(summary, "chat/") {
		t.Error("the confirmation summary does not name chat/, the encrypted store P0-53 was about")
	}
	if !strings.Contains(summary, "NOT REMOVED") {
		t.Error("the confirmation summary does not distinguish what is kept from what is removed")
	}
	if !strings.Contains(summary, "RIGRUN_BUILD_DIR") {
		t.Error("the confirmation summary does not mention the one case where a wiped store can live outside the data directory")
	}
}

// TestWipeCoverageReasonRejectsUnknownNames documents the deliberate choice
// that unnamed entries are untouched rather than swept.
func TestWipeCoverageReasonRejectsUnknownNames(t *testing.T) {
	if _, err := WipeCoverageReason("chat"); err != nil {
		t.Fatalf("chat/ should be in the manifest: %v", err)
	}
	if _, err := WipeCoverageReason("not-a-store"); err == nil {
		t.Error("WipeCoverageReason accepted a name the manifest does not have; callers must be able to tell covered from uncovered")
	}
}
