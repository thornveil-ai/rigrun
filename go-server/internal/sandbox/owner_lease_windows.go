// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

//go:build windows

package sandbox

import (
	"errors"

	"golang.org/x/sys/windows"
)

// WINDOWS LEASE: EXCLUSIVE SHARE MODE
//
// `dwShareMode = 0` on CreateFile means no other handle may be opened to this
// file at all. A second process asking for it gets ERROR_SHARING_VIOLATION,
// which is the "somebody is alive" answer; an owner that died has its handle
// closed by the kernel, so the next ask succeeds and that is the "orphaned"
// answer.
//
// Chosen over LockFileEx because a byte-range lock needs a separate open, and
// that open itself succeeds against a live owner -- which would leave the
// "alive" and "dead" cases distinguished only by a second call that can fail
// for unrelated reasons. Share mode collapses both into the open.

type windowsLease struct {
	h windows.Handle
}

func (l *windowsLease) release() {
	if l == nil || l.h == windows.InvalidHandle {
		return
	}
	_ = windows.CloseHandle(l.h)
	l.h = windows.InvalidHandle
}

// acquireLease creates (or truncates) the lease file and holds it exclusively.
func acquireLease(path string) (leaseHandle, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(
		p,
		windows.GENERIC_WRITE,
		// FILE_SHARE_DELETE and NOTHING ELSE, and the asymmetry is the point.
		//
		// Refusing read and write sharing is what makes this a lease: a second
		// CreateFile asking for GENERIC_WRITE gets ERROR_SHARING_VIOLATION,
		// which is the "somebody is alive" answer.
		//
		// Permitting DELETE sharing was added after this broke something real.
		// An exclusive handle inside the data directory makes that directory
		// UNDELETABLE on Windows, and `internal/server`'s in-process boot tests
		// point the data directory at t.TempDir(): the lease survived the
		// server object, so TempDir's RemoveAll failed with "the process cannot
		// access the file because it is being used by another process" and
		// failed a test that has nothing to do with sandboxes.
		//
		// The cost is bounded and it falls on the safe side. Somebody who
		// deletes a LIVE owner's lease turns OwnerAlive into OwnerUnknown,
		// which declines to reap; nobody can turn OwnerAlive into OwnerDead,
		// because that needs the lock to be free and deletion does not free it.
		windows.FILE_SHARE_DELETE,
		nil,
		windows.CREATE_ALWAYS,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		return nil, err
	}
	return &windowsLease{h: h}, nil
}

// probeLease asks whether anybody is holding the lease at path.
//
// OPEN_EXISTING, never CREATE: a missing lease file is INDETERMINATE and must
// not be manufactured into a free one. Creating it here would make the first
// sweep on a fresh machine declare every foreign owner dead.
func probeLease(path string) leaseState {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return leaseIndeterminate
	}
	h, err := windows.CreateFile(
		p,
		windows.GENERIC_WRITE,
		// The same share mask the owner asked for. It must be no WIDER than
		// the owner's, or the probe would be compatible with a live lease and
		// report it free -- which is a reaper that kills running containers.
		windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err == nil {
		_ = windows.CloseHandle(h)
		return leaseFree
	}
	if errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		return leaseHeld
	}
	// ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_ACCESS_DENIED and
	// everything else: no answer. Deliberately not split further -- every one
	// of them leads to the same decision, and a switch listing them invites
	// the next reader to add a branch that reaps on one.
	return leaseIndeterminate
}
