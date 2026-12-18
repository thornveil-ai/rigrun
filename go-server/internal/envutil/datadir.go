// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package envutil

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// DataDirEnvVar names the directory every persistent store writes into.
const DataDirEnvVar = "RIGRUN_DATA_DIR"

// DataDir returns the directory RigRun keeps its data in: RIGRUN_DATA_DIR when
// set, otherwise ~/.rigrun.
//
// THE EVENT THIS EXISTS FOR (P5-26). cmd/serve resolved RIGRUN_DATA_DIR itself,
// in one function, and handed the result to the stores that happened to take a
// path argument. Every store that resolved its own path -- the feedback
// database, the chat history, all nine of internal/storage -- called
// os.UserHomeDir() directly and never saw the variable. So a verify launch with
// the data dir redirected still opened feedback.db in the REAL profile: two
// servers sharing one file, and a run that believed it was writing to a scratch
// directory writing to production instead. The same split is why
// docker-compose.production.yml's RIGRUN_DATA_DIR=/data moved only part of the
// state; the rest went to a home directory that a distroless image may not even
// have.
//
// The fix is not "remember to check the variable in each new store" -- that is
// the instruction that was already there and was already missed a dozen times.
// It is that there is now exactly ONE place that answers the question, and
// TestNoStoreResolvesItsOwnDataDir fails when a new store answers it privately.
//
// Trailing whitespace is trimmed because an env var set from a shell script or
// a compose file routinely carries some, and a path with a stray space is a
// silently different directory rather than an error.
//
// P0-66. Because this is the ONE place the profile is opened, it is also the
// one place the invariant "a process may only touch the profile it was told to
// touch" can be asserted. guardProfileRoot does that, and DataDir returns its
// error instead of a directory: a process that cannot establish which profile
// it owns must refuse to run, not pick one. See profileguard.go for which of
// the three known mechanisms that covers, and which it provably does not.
func DataDir() (string, error) {
	root, explicit, err := resolveDataDir()
	if err != nil {
		return "", err
	}
	if err := guardProfileRoot(root, explicit); err != nil {
		return "", err
	}
	return root, nil
}

// resolveDataDir answers the question; guardProfileRoot decides whether this
// process is allowed the answer.
//
// Split so the guard can tell an EXPLICIT RIGRUN_DATA_DIR -- an instruction
// someone typed -- from the silent default, whatever this process happens to
// call home. The returned path alone cannot carry that distinction, and it is
// the distinction the development-build rule turns on.
func resolveDataDir() (root string, explicit bool, err error) {
	if v := strings.TrimSpace(os.Getenv(DataDirEnvVar)); v != "" {
		return v, true, nil
	}
	home, homeErr := os.UserHomeDir()
	if homeErr != nil {
		return "", false, fmt.Errorf("resolving the data directory: no %s set and no home directory: %w", DataDirEnvVar, homeErr)
	}
	return filepath.Join(home, ".rigrun"), false, nil
}

// DataPath joins elem onto DataDir.
func DataPath(elem ...string) (string, error) {
	dir, err := DataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(append([]string{dir}, elem...)...), nil
}
