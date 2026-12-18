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

// On Windows a directory's DACL does two jobs. It gates who may list, add to,
// and delete from the container, and -- through its inheritable ACEs -- it is
// the template stamped onto every child created inside it. os.Chmod touches
// neither; it only toggles the read-only attribute, and os.Stat then reports a
// synthesised 0777 for the directory no matter what the DACL says.

// secureDir replaces the directory's DACL with a protected ACL granting full
// control to exactly three principals -- the directory's owner, SYSTEM, and the
// local Administrators group -- and marks every one of those grants
// inheritable by both sub-containers and objects.
//
// PROTECTED stops ~/.rigrun from widening whenever the user profile above it
// does. Inheritable is the half that matters more here: it means a file created
// under this directory tomorrow, by code written by someone who never read this
// package, is owner-only from the moment it exists. Hardening today's seven key
// files without this leaves the eighth wrong again.
//
// SYSTEM and Administrators are kept for the same reason fileperm_windows.go
// keeps them: both can already take ownership of anything on the host, so
// excluding them buys no confidentiality and breaks backup, AV, and service
// accounts. It is the same owner-plus-superuser shape mode 0700 has on Unix.
func secureDir(path string) error {
	owner, err := fileOwnerSID(path)
	if err != nil {
		return fmt.Errorf("cannot determine owner of directory %s: %w", path, err)
	}

	system, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		return fmt.Errorf("cannot resolve SYSTEM SID: %w", err)
	}
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return fmt.Errorf("cannot resolve Administrators SID: %w", err)
	}

	// Same reasoning as secureFile: an elevated process owns what it creates as
	// BUILTIN\Administrators, and a directory granting only owner+SYSTEM+admins
	// is untraversable to the non-elevated user who owns the data inside it.
	me, err := processUserSID()
	if err != nil {
		return fmt.Errorf("AU-9: %w", err)
	}

	entries := []windows.EXPLICIT_ACCESS{
		grantFullControlInheritable(owner),
		grantFullControlInheritable(system),
		grantFullControlInheritable(admins),
	}
	if !windows.EqualSid(me, owner) {
		entries = append(entries, grantFullControlInheritable(me))
	}

	acl, err := windows.ACLFromEntries(entries, nil)
	if err != nil {
		return fmt.Errorf("cannot build owner-only ACL for directory %s: %w", path, err)
	}

	err = windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, acl, nil,
	)
	if err != nil {
		return fmt.Errorf("cannot restrict directory %s to owner-only: %w", path, err)
	}
	return nil
}

// verifyDirSecurity fails unless the directory's DACL is protected against
// inheritance, every allow-ACE names the owner, SYSTEM, or Administrators, and
// at least one of those grants is inheritable.
//
// The third clause is not decoration. Protected-plus-allowlist alone proves the
// directory is closed today; the inheritable grant is what proves the property
// this whole file exists for -- that a file created here later is owner-only
// without anybody hardening it. A protected DACL with no inheritable ACE would
// pass a naive check while leaving the next file to be stamped from the
// creating token's default DACL, which is not a thing this package controls.
func verifyDirSecurity(path string) error {
	sd, err := windows.GetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.OWNER_SECURITY_INFORMATION,
	)
	if err != nil {
		return fmt.Errorf("failed to read security descriptor of directory %s: %w", path, err)
	}

	control, _, err := sd.Control()
	if err != nil {
		return fmt.Errorf("failed to read DACL control bits of directory %s: %w", path, err)
	}
	if control&windows.SE_DACL_PROTECTED == 0 {
		return fmt.Errorf("permissions too open: DACL on directory %s is inherited, so it widens whenever the parent directory does", path)
	}

	owner, _, err := sd.Owner()
	if err != nil {
		return fmt.Errorf("failed to read owner of directory %s: %w", path, err)
	}

	dacl, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("failed to read DACL of directory %s: %w", path, err)
	}
	if dacl == nil {
		// A NULL DACL grants everyone full control.
		return fmt.Errorf("permissions too open: directory %s has a NULL DACL, which grants full access to everyone", path)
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

	const inheritable = windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE
	sawInheritableGrant := false

	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return fmt.Errorf("failed to read ACE %d of directory %s: %w", i, path, err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			// Deny ACEs only narrow access.
			continue
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !sidIn(sid, allowed) {
			return fmt.Errorf("permissions too open: directory %s grants access to %s", path, sid.String())
		}
		if ace.Header.AceFlags&inheritable == inheritable {
			sawInheritableGrant = true
		}
	}

	if !sawInheritableGrant {
		return fmt.Errorf("directory %s has no inheritable owner grant, so files created inside it are not owner-only by default", path)
	}
	return nil
}

// grantFullControlInheritable is grantFullControl with the inheritance flags a
// container needs so its children are stamped with the same ACL.
func grantFullControlInheritable(sid *windows.SID) windows.EXPLICIT_ACCESS {
	ea := grantFullControl(sid)
	ea.Inheritance = windows.SUB_CONTAINERS_AND_OBJECTS_INHERIT
	return ea
}
