// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

//go:build !windows
// +build !windows

package audit

import (
	"fmt"
	"os"
)

// auditDirMode is the only mode a directory holding audit or key material may
// hold: owner read/write/traverse, nothing for group, nothing for other.
const auditDirMode os.FileMode = 0700

// secureDir chmods the directory to 0700.
//
// The explicit chmod is required for the same reason it is on files: MkdirAll's
// mode applies only when the directory is created and is masked by the umask,
// so a directory first created by a umask-022 process is 0755 and every later
// MkdirAll(dir, 0700) against the existing path is a no-op that returns nil.
// That is exactly how ~/.rigrun/chat ended up 0755 despite the code asking for
// something tighter elsewhere.
func secureDir(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("cannot stat directory %s: %w", path, err)
	}
	if !info.IsDir() {
		return fmt.Errorf("%s is not a directory", path)
	}
	if err := os.Chmod(path, auditDirMode); err != nil {
		return fmt.Errorf("cannot restrict directory %s to owner-only: %w", path, err)
	}
	return nil
}

// verifyDirSecurity fails if any group or other permission bit is set.
//
// The read bit matters as much as the write bit here: a listable directory of
// encrypted conversations still discloses how many conversations there are and
// what their identifiers are.
func verifyDirSecurity(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("failed to stat directory %s: %w", path, err)
	}
	if !info.IsDir() {
		return fmt.Errorf("%s is not a directory", path)
	}
	if perm := info.Mode().Perm(); perm&0077 != 0 {
		return fmt.Errorf("permissions too open on directory %s: %o (should be 0700)", path, perm)
	}
	return nil
}
