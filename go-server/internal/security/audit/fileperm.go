// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// fileperm.go - AU-9 owner-only enforcement for audit artifacts.
//
// AU-9 (Protection of Audit Information) requires that audit records be
// readable and writable only by the principal that owns them. Passing 0600 to
// os.OpenFile does NOT achieve that on its own:
//
//   - The mode argument applies only when the file is CREATED, and is masked by
//     the process umask. A log first created under umask 022 lands at 0644 and
//     stays 0644 for the rest of its life, because every later OpenFile with
//     O_CREATE on an existing path silently ignores the mode.
//   - On Windows the mode argument is close to meaningless: Go maps it onto the
//     read-only attribute and nothing else, so os.Stat reports 0666 for any
//     writable file no matter what was requested. Real access control there is
//     the NTFS DACL, which Go's file mode never touches.
//
// So enforcement is an explicit, separate step performed after every open, and
// verification reads back what the OS actually stored rather than trusting the
// mode we asked for. Both halves fail closed: if owner-only access cannot be
// established, the caller is expected to refuse to log rather than write audit
// records that other principals can read or forge.
package audit

import (
	"fmt"
	"path/filepath"
	"strings"
	"time"
)

// SecureFile restricts an audit artifact to owner-only access and then proves
// it, returning an error if either step fails.
//
// Callers MUST treat a non-nil return as fatal for audit logging. Downgrading
// to "log anyway and warn" reintroduces exactly the AU-9 gap this function
// exists to close.
func SecureFile(path string) error {
	if err := secureFile(path); err != nil {
		return err
	}
	// Never assume the enforcement took. chmod can succeed on a filesystem
	// that does not implement mode bits, and a DACL write can be reordered by
	// an inheritance rule; the only trustworthy answer is a fresh read.
	return VerifyFileSecurity(path)
}

// VerifyFileSecurity reports whether an audit artifact is currently readable
// only by its owner. It is the read-only half of SecureFile and is what
// integrity verification consults.
func VerifyFileSecurity(path string) error {
	return verifyFileSecurity(path)
}

// RotatedLogPattern is the timestamp suffix rotation appends to an audit log:
// "<base>_20060102_150405<ext>". Matching it exactly keeps the startup sweep
// below from touching unrelated files that happen to share the directory.
const rotatedTimestampLayout = "20060102_150405"

// SecureRotatedLogs applies SecureFile to every rotated sibling of activePath.
//
// This exists because the fix for a log created world-readable is not complete
// if it only covers the file currently being appended to: rotation renames that
// file, permissions and all, so a directory of 0644 archives is the same AU-9
// exposure with an older mtime. Grandfathering them in would leave the control
// permanently unenforceable for anyone who has ever run the server.
//
// It fails closed. An audit record that cannot be protected is reported, not
// skipped.
func SecureRotatedLogs(activePath string) error {
	ext := filepath.Ext(activePath)
	base := strings.TrimSuffix(activePath, ext)

	matches, err := filepath.Glob(base + "_*" + ext)
	if err != nil {
		return fmt.Errorf("AU-9: cannot enumerate rotated audit logs for %s: %w", activePath, err)
	}

	for _, candidate := range matches {
		stamp := strings.TrimSuffix(strings.TrimPrefix(candidate, base+"_"), ext)
		if _, err := time.Parse(rotatedTimestampLayout, stamp); err != nil {
			// Not produced by Rotate(); not ours to re-permission.
			continue
		}
		if err := SecureFile(candidate); err != nil {
			return fmt.Errorf("AU-9: rotated audit log %s cannot be made owner-only: %w", candidate, err)
		}
	}
	return nil
}
