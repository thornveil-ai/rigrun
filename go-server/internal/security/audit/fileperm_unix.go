// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

//go:build !windows
// +build !windows

package audit

import (
	"fmt"
	"os"
)

// auditFileMode is the only mode an audit artifact may hold: owner read/write,
// nothing for group, nothing for other.
const auditFileMode os.FileMode = 0600

// secureFile chmods the artifact to 0600.
//
// An explicit chmod is required rather than relying on the OpenFile mode:
// OpenFile applies its mode only on creation and only after the umask, so an
// existing 0644 log — which is what this codebase actually had on disk — is
// never tightened by reopening it.
func secureFile(path string) error {
	if err := os.Chmod(path, auditFileMode); err != nil {
		return fmt.Errorf("AU-9: cannot restrict audit file %s to owner-only: %w", path, err)
	}
	return nil
}

// verifyFileSecurity fails if any group or other permission bit is set.
func verifyFileSecurity(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("failed to stat audit file %s: %w", path, err)
	}
	if perm := info.Mode().Perm(); perm&0077 != 0 {
		return fmt.Errorf("permissions too open on %s: %o (should be 0600)", path, perm)
	}
	return nil
}
