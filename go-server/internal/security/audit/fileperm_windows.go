// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

//go:build windows
// +build windows

package audit

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// On Windows, os.Chmod only toggles the read-only attribute, and os.Stat
// synthesises 0666 for every writable file. A mode-bit check there is a check
// of a constant: it can neither pass for a hardened file nor fail for an open
// one, which is why the previous 0077 test made AU-9 unsatisfiable on this
// platform. Access control here is the NTFS DACL, so that is what gets written
// and what gets read back.

// secureFile replaces the artifact's DACL with a protected, non-inheriting ACL
// granting full control to exactly three principals: the file's owner, SYSTEM,
// and the local Administrators group.
//
// The DACL is marked PROTECTED so it no longer inherits from the parent
// directory. Without that flag, widening the ACL on ~/.rigrun would silently
// widen every audit log inside it, and the log would be group-readable again
// without anything having touched the log.
//
// SYSTEM and Administrators are retained deliberately: both can already take
// ownership of any file on the host, so excluding them buys no confidentiality
// while guaranteeing that backup, AV, and service-account access break. This
// matches the owner-plus-superuser model that mode 0600 has on Unix, where root
// is likewise not excluded.

// processUserSID is the human (or service account) this process is actually
// running as.
//
// It is granted ALONGSIDE the file's owner, and the distinction is not academic:
// a file created by an elevated process is owned by BUILTIN\Administrators, not
// by the person at the keyboard. Granting only the owner then produces a DACL of
// {SYSTEM, Administrators} with the user absent — and in a normal, non-elevated
// token the Administrators SID is deny-only, so the application is locked out of
// its own state directory the next time it starts without elevation.
//
// That is not hypothetical. It happened on the development machine: ~/.rigrun
// and audit.log ended up owned by Administrators with no grant for the user, and
// the only reason nothing broke immediately is that the running processes still
// held tokens obtained before the change. For master.key that failure mode is
// not a lockout, it is the user losing access to every encrypted conversation.
func processUserSID() (*windows.SID, error) {
	token := windows.GetCurrentProcessToken()
	user, err := token.GetTokenUser()
	if err != nil {
		return nil, fmt.Errorf("cannot determine the current process user: %w", err)
	}
	return user.User.Sid, nil
}

func secureFile(path string) error {
	owner, err := fileOwnerSID(path)
	if err != nil {
		return fmt.Errorf("AU-9: cannot determine owner of audit file %s: %w", path, err)
	}

	system, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		return fmt.Errorf("AU-9: cannot resolve SYSTEM SID: %w", err)
	}
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return fmt.Errorf("AU-9: cannot resolve Administrators SID: %w", err)
	}

	me, err := processUserSID()
	if err != nil {
		return fmt.Errorf("AU-9: %w", err)
	}

	entries := []windows.EXPLICIT_ACCESS{
		grantFullControl(owner),
		grantFullControl(system),
		grantFullControl(admins),
	}
	// Only when the process user is not already the owner, so the common case
	// does not carry a duplicate ACE.
	if !windows.EqualSid(me, owner) {
		entries = append(entries, grantFullControl(me))
	}

	acl, err := windows.ACLFromEntries(entries, nil)
	if err != nil {
		return fmt.Errorf("AU-9: cannot build owner-only ACL for %s: %w", path, err)
	}

	err = windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, acl, nil,
	)
	if err != nil {
		return fmt.Errorf("AU-9: cannot restrict audit file %s to owner-only: %w", path, err)
	}
	return nil
}

// verifyFileSecurity fails unless the artifact's DACL is protected against
// inheritance and every allow-ACE names the owner, SYSTEM, or Administrators.
//
// This is a positive check (an allowlist of principals) rather than a scan for
// a handful of known-bad groups: a blocklist passes any principal nobody
// thought to enumerate, which is not a property AU-9 can be built on.
func verifyFileSecurity(path string) error {
	sd, err := windows.GetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.OWNER_SECURITY_INFORMATION,
	)
	if err != nil {
		return fmt.Errorf("failed to read security descriptor of %s: %w", path, err)
	}

	control, _, err := sd.Control()
	if err != nil {
		return fmt.Errorf("failed to read DACL control bits of %s: %w", path, err)
	}
	if control&windows.SE_DACL_PROTECTED == 0 {
		return fmt.Errorf("permissions too open: DACL on %s is inherited, so it widens whenever the parent directory does", path)
	}

	owner, _, err := sd.Owner()
	if err != nil {
		return fmt.Errorf("failed to read owner of %s: %w", path, err)
	}

	dacl, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("failed to read DACL of %s: %w", path, err)
	}
	if dacl == nil {
		// A NULL DACL grants everyone full control.
		return fmt.Errorf("permissions too open: %s has a NULL DACL, which grants full access to everyone", path)
	}

	system, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		return fmt.Errorf("cannot resolve SYSTEM SID: %w", err)
	}
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return fmt.Errorf("cannot resolve Administrators SID: %w", err)
	}
	me, err := processUserSID()
	if err != nil {
		return fmt.Errorf("failed to determine the current process user: %w", err)
	}

	allowed := []*windows.SID{owner, system, admins, me}

	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return fmt.Errorf("failed to read ACE %d of %s: %w", i, path, err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			// Deny ACEs only narrow access; they cannot make the file readable
			// by a principal the allow-ACEs did not already admit.
			continue
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !sidIn(sid, allowed) {
			return fmt.Errorf("permissions too open: %s grants access to %s", path, sid.String())
		}
	}
	return nil
}

// fileOwnerSID returns the file's current owner, which is the principal the
// hardened DACL is written for.
func fileOwnerSID(path string) (*windows.SID, error) {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return nil, err
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return nil, err
	}
	if owner == nil {
		return nil, fmt.Errorf("security descriptor has no owner")
	}
	return owner, nil
}

func grantFullControl(sid *windows.SID) windows.EXPLICIT_ACCESS {
	return windows.EXPLICIT_ACCESS{
		AccessPermissions: windows.GENERIC_ALL,
		AccessMode:        windows.GRANT_ACCESS,
		Inheritance:       windows.NO_INHERITANCE,
		Trustee: windows.TRUSTEE{
			TrusteeForm:  windows.TRUSTEE_IS_SID,
			TrusteeType:  windows.TRUSTEE_IS_UNKNOWN,
			TrusteeValue: windows.TrusteeValueFromSID(sid),
		},
	}
}

func sidIn(sid *windows.SID, set []*windows.SID) bool {
	for _, candidate := range set {
		if candidate != nil && candidate.Equals(sid) {
			return true
		}
	}
	return false
}
