// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

//go:build !windows

package sandbox

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

// UNIX LEASE: flock(LOCK_EX|LOCK_NB)
//
// The property this relies on is the same one the Windows half relies on and
// the reason a pid was rejected: the kernel drops an flock when the last file
// descriptor referring to that open file description is closed, which happens
// on EVERY process exit including SIGKILL. There is nothing to clean up and
// nothing to time out.
//
// flock rather than fcntl/POSIX locks deliberately. POSIX record locks are
// released when ANY descriptor for the file is closed by the process, so a
// probe that opened the owner's own lease file inside the owner's own process
// would silently drop the owner's lock. flock is per open-file-description and
// has no such footgun.
//
// NOT MEASURED ON THIS BOX. Wave 64E ran on Windows; this half is compiled for
// linux and darwin (`GOOS=linux go build`) and its logic is exercised by the
// platform-independent tests in reap_test.go through ownerOf, but the flock
// call itself has not been observed here. That is an exit-2, not a claim.

type unixLease struct {
	f *os.File
}

func (l *unixLease) release() {
	if l == nil || l.f == nil {
		return
	}
	_ = unix.Flock(int(l.f.Fd()), unix.LOCK_UN)
	_ = l.f.Close()
	l.f = nil
}

// acquireLease creates the lease file and holds an exclusive flock on it.
func acquireLease(path string) (leaseHandle, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, err
	}
	return &unixLease{f: f}, nil
}

// probeLease asks whether anybody is holding the lease at path.
//
// No O_CREATE: a missing lease file is INDETERMINATE and must not be
// manufactured into a free one, which would make the first sweep on a fresh
// machine declare every foreign owner dead.
func probeLease(path string) leaseState {
	f, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		return leaseIndeterminate
	}
	defer func() { _ = f.Close() }()

	err = unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	if err == nil {
		_ = unix.Flock(int(f.Fd()), unix.LOCK_UN)
		return leaseFree
	}
	if errors.Is(err, unix.EWOULDBLOCK) {
		return leaseHeld
	}
	return leaseIndeterminate
}
