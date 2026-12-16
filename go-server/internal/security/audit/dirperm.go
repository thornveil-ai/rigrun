// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// dirperm.go - the directory half of fileperm.go.
//
// Hardening files one at a time treats the symptom. Every loose DACL found
// under ~/.rigrun was inherited from ~/.rigrun itself, so the directory is the
// thing that is actually wrong: tighten the seven key files known today and the
// eighth one someone adds next month is born wrong again, because it inherits
// from a container nobody ever fixed.
//
// A directory carries the exposure twice over.
//
//   - On Unix the mode on a directory is the gate on the files inside it. A
//     0700 directory makes a 0644 file inside unreachable by any other account,
//     because they cannot traverse in to open it. A 0755 one publishes the
//     listing: with encrypted-at-rest chat files that listing is still the set
//     of conversation IDs and how many there are.
//   - On Windows a container's DACL is the template every child is stamped with
//     at creation. Making it PROTECTED and inheritable is the only change that
//     is prospective rather than retroactive -- it fixes files that do not
//     exist yet.
//
// Same discipline as SecureFile: enforce, then re-read and prove it, and fail
// closed if either half does not hold.
package audit

// SecureDir restricts a directory to owner-only access and then proves it.
//
// On Windows the ACL written is also marked inheritable, so files created in
// the directory afterwards are owner-only without anyone remembering to harden
// them. That is the point: it is the only half of this that protects code
// nobody has written yet.
//
// Callers MUST treat a non-nil return as fatal. A directory that cannot be
// made owner-only is one whose contents another principal can list, replace, or
// delete regardless of how well each individual file is protected.
func SecureDir(path string) error {
	if err := secureDir(path); err != nil {
		return err
	}
	// Never assume the enforcement took: chmod succeeds on filesystems that do
	// not implement mode bits, and a DACL write can be reordered by an
	// inheritance rule. The only trustworthy answer is a fresh read.
	return VerifyDirSecurity(path)
}

// VerifyDirSecurity reports whether a directory is currently listable and
// writable only by its owner. It is the read-only half of SecureDir.
func VerifyDirSecurity(path string) error {
	return verifyDirSecurity(path)
}
