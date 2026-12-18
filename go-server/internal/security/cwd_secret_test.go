// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// P1-31. No secret is ever written relative to the working directory.
//
// The defect these guard was a one-line "if the home directory cannot be
// resolved, use ./.rigrun instead" in each resolver. That trade looks like
// robustness and is the opposite of it: the master key that unseals every
// conversation on the machine gets created wherever the process happens to be
// standing -- a git checkout, a temp directory, a mounted share -- and nothing
// afterwards notices or moves it. "I cannot find your home directory" is a
// failure an operator sees and fixes in a minute. A key silently written next
// to the source tree is one nobody sees at all, and the exposure lasts as long
// as the directory does.
//
// The test is in two halves because either alone is insufficient. The
// behavioural half proves the refusal for real: an unresolvable home, an empty
// working directory, and nothing in it afterwards. The source half is the
// tripwire, because the behavioural half only covers the resolvers somebody
// remembered to list.

// unresolvableHome makes os.UserHomeDir fail and puts the process in an empty
// directory, so anything that falls back to the working directory leaves
// visible evidence.
//
// os.UserHomeDir reads USERPROFILE on Windows and HOME everywhere else and
// returns an error when the relevant variable is empty; HOMEDRIVE/HOMEPATH are
// cleared because libraries reassemble the real profile path out of them.
func unresolvableHome(t *testing.T) string {
	t.Helper()
	cwd := t.TempDir()
	t.Chdir(cwd)
	t.Setenv("HOME", "")
	t.Setenv("USERPROFILE", "")
	t.Setenv("HOMEDRIVE", "")
	t.Setenv("HOMEPATH", "")
	if _, err := os.UserHomeDir(); err == nil {
		t.Skip("os.UserHomeDir still resolves with HOME and USERPROFILE empty; this platform cannot be made homeless")
	}
	return cwd
}

func TestNoSecretIsPlacedRelativeToTheWorkingDirectory(t *testing.T) {
	cwd := unresolvableHome(t)

	// Each of these used to answer with a path under the working directory
	// instead of failing. The name is what the failure message says, so a
	// regression names the secret rather than a line number.
	refusals := []struct {
		what string
		call func() (string, error)
	}{
		{"the master key", defaultKeyStorePath},
		{"the ~/.rigrun home", RigrunHomeDir},
		{"the cache", DefaultCachePathForEncryption},
		{"the audit log", DefaultAuditPath},
		{"the RBAC store", DefaultRBACStoragePath},
		{"the agreements store", defaultAgreementsPath},
	}
	for _, r := range refusals {
		path, err := r.call()
		if err == nil {
			t.Errorf("with no resolvable home, the resolver for %s answered %q instead of refusing", r.what, path)
		}
		if path != "" {
			t.Errorf("the resolver for %s returned a path (%q) alongside its error; a caller that ignores the error still writes somewhere", r.what, path)
		}
	}

	// The keystore constructor is the one that is actually reached: it is what
	// NewEncryptionManager calls, which is what the chat store calls to unseal
	// conversations.
	if store, err := NewKeyStore(); err == nil {
		t.Errorf("NewKeyStore built a key store with no resolvable home: %#v", store)
		// Deliberately go through with the write. A store that merely
		// EXISTS is not yet the exposure; the exposure is a master key on
		// disk beside the working directory, and the directory check at the
		// end of this test is what has to see it. With the fallback
		// restored this leaves .rigrun/master.key under the temp cwd.
		if key, keyErr := GenerateMasterKey(); keyErr == nil {
			_ = store.Store(key)
		}
	}
	if em, err := NewEncryptionManager(); err == nil {
		t.Errorf("NewEncryptionManager initialised with no resolvable home: %#v", em)
	}

	// The audit logger's empty-path branch resolves the default, and used to
	// resolve it to a path under the working directory.
	if lg, err := NewAuditLogger(""); err == nil {
		if lg != nil {
			_ = lg.Close()
		}
		t.Error("NewAuditLogger with an empty path built a logger with no resolvable home")
	}

	// The proof the item actually asks for: nothing landed in the working
	// directory. An error return that still created the file would satisfy
	// every assertion above and fail this one.
	entries, err := os.ReadDir(cwd)
	if err != nil {
		t.Fatalf("reading the working directory back: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		sort.Strings(names)
		t.Fatalf("refusing to resolve a home still created %d entry/entries under the working directory %s: %v",
			len(names), cwd, names)
	}
}

// knownWorkingDirectoryFallbacks are the two remaining instances of the P1-31
// pattern, listed rather than fixed, deliberately.
//
// Both store compliance RECORDS -- rules-of-behavior acknowledgments and
// training completions -- not secrets, which is the class the item is about.
// Converting them means changing NewRulesManager and NewTrainingManager to
// return an error, which ripples through their globals and roughly thirty call
// sites across internal/cli and their own test files. That is a larger and
// noisier change than the item asks for, so it is named here where it is
// visible in code rather than only in a report.
//
// This is an allowlist and not a suppression: anything NEW that matches fails
// this test immediately.
var knownWorkingDirectoryFallbacks = map[string]string{
	"internal/security/rulesofbehavior.go": "defaultRulesPath, ~/.rigrun/rules_of_behavior.json",
	"internal/security/training.go":        "DefaultTrainingDataPath, ~/.rigrun/training.json",
}

func TestNoHomeFallbackToTheWorkingDirectoryRemains(t *testing.T) {
	t.Parallel()

	root := moduleRootForCWDScan(t)

	// Assembled rather than written out, so this file does not match itself.
	dotLiteral := string([]byte{'"', '.', '"'})
	joinDot := "filepath.Join(" + dotLiteral + ","

	var found []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "node_modules", "vendor", "testdata", "archive":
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
		if _, known := knownWorkingDirectoryFallbacks[rel]; known {
			return nil
		}

		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		for i, line := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(line)
			// A home-directory variable assigned the working directory.
			if strings.HasSuffix(trimmed, "= "+dotLiteral) &&
				strings.Contains(strings.ToLower(trimmed), "home") {
				found = append(found, rel+":"+strconv.Itoa(i+1)+": "+trimmed)
			}
			// A RigRun state path joined onto the working directory.
			if strings.Contains(trimmed, joinDot) && strings.Contains(trimmed, ".rigrun") {
				found = append(found, rel+":"+strconv.Itoa(i+1)+": "+trimmed)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking the module: %v", err)
	}

	if len(found) > 0 {
		sort.Strings(found)
		t.Errorf("%d working-directory fallback(s) for the home directory:\n  %s\n\nA RigRun state path resolved against the working directory is created wherever the process was started -- a git checkout, a temp directory, a share -- and for a secret that is a different exposure class from failing outright. Resolve it from the home directory or return an error; see P1-31 and security.RigrunHomeDir.",
			len(found), strings.Join(found, "\n  "))
	}
}

// moduleRootForCWDScan walks up from this package to the directory holding
// go.mod. Named distinctly because internal/testhome has its own unexported
// copy that this package cannot reach.
func moduleRootForCWDScan(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, statErr := os.Stat(filepath.Join(dir, "go.mod")); statErr == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("no go.mod above %s", dir)
		}
		dir = parent
	}
}
