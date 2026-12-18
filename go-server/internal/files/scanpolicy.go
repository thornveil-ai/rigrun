// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package files

import (
	"errors"
	"fmt"
	"strings"
)

// UPLOAD SCAN POLICY (P1-10)
//
// A VirusScanner existed in this package, with tests, and nothing called it.
// Wiring it up forces a decision this codebase had never made: what happens to
// an upload when the scanner cannot be reached. ClamAV is not installed on a
// stock RigRun host, so that is not an edge case, it is the normal case.
//
// The shape of the answer is taken from sandbox.HostExecutionPolicy, which
// solved the same problem for code execution when Docker is missing: a named
// policy, a default that preserves what the product has always done, an
// operator switch, and a refusal that names the setting that would change it.
//
// There are exactly two policies, and the missing third one is the point:
//
//   - "off"      nothing is scanned. Unconditional. It never asks whether a
//                scanner is reachable, so it cannot be the reason a scan was
//                skipped on a machine where scanning was supposed to happen.
//   - "required" everything is scanned. An upload that cannot be scanned is
//                refused. Not accepted, not deferred, not logged-and-passed.
//
// "scan if clamd happens to be up" is deliberately absent. It reads as the
// pragmatic middle, but it makes enforcement a property of machine state
// rather than operator intent, and it fails open exactly when it matters:
// anyone who can stop clamd turns scanning off for everybody, silently.

// ScanPolicy is how far an operator has required uploads to be scanned.
type ScanPolicy int

const (
	// ScanOff performs no scanning at all. This is the default; see
	// DefaultScanPolicy for why.
	ScanOff ScanPolicy = iota

	// ScanRequired scans every upload and refuses any upload it cannot scan.
	ScanRequired
)

// DefaultScanPolicy is what applies when nothing is configured.
//
// It is ScanOff, not ScanRequired, and that is a considered choice rather than
// a convenience. Defaulting to ScanRequired on a fleet where no host runs
// clamd turns a never-scanned upload path into a never-working one; the first
// operator to hit a wall of 503s reaches for the fastest switch that makes
// them stop, which is this one, and arrives here having thought about it less.
// ScanOff is honest about the state the product is actually in, it is logged
// at startup, and deployment_profile = "il5" refuses to accept it.
const DefaultScanPolicy = ScanOff

// ScanPolicyValues lists every accepted setting, so error messages and
// documentation cannot drift from the parser.
func ScanPolicyValues() []string {
	return []string{"off", "required"}
}

// String returns the value an operator writes in configuration.
func (p ScanPolicy) String() string {
	switch p {
	case ScanOff:
		return "off"
	case ScanRequired:
		return "required"
	default:
		return fmt.Sprintf("ScanPolicy(%d)", int(p))
	}
}

// ParseScanPolicy reads an operator-supplied setting. An empty string is an
// error rather than the default, so callers decide explicitly whether "unset"
// means "use the default" or "the operator wrote something empty".
func ParseScanPolicy(raw string) (ScanPolicy, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "off", "disabled", "none":
		return ScanOff, nil
	case "required", "on", "enabled":
		return ScanRequired, nil
	default:
		return 0, fmt.Errorf("unknown virus scan policy %q (valid: %s)",
			raw, strings.Join(ScanPolicyValues(), ", "))
	}
}

// SCANNER ADDRESS

// ScannerAddress is a parsed clamd endpoint.
type ScannerAddress struct {
	// Network is "unix" or "tcp".
	Network string
	// Address is the socket path or host:port.
	Address string
}

// ParseScannerAddress reads an operator-supplied clamd endpoint.
//
// Accepted forms:
//
//	""                                empty -> the platform default Unix socket
//	"unix:/var/run/clamav/clamd.ctl"  explicit Unix socket
//	"tcp:127.0.0.1:3310"              explicit TCP
//	"/var/run/clamav/clamd.ctl"       leading slash implies Unix
//
// Anything else is an error. A misspelled endpoint must not become a scanner
// that quietly never connects.
func ParseScannerAddress(raw string) (ScannerAddress, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ScannerAddress{Network: "unix", Address: clamavDefaultSocket}, nil
	}

	switch {
	case strings.HasPrefix(raw, "unix:"):
		path := strings.TrimSpace(strings.TrimPrefix(raw, "unix:"))
		if path == "" {
			return ScannerAddress{}, errors.New(`clamav address "unix:" has no socket path`)
		}
		return ScannerAddress{Network: "unix", Address: path}, nil

	case strings.HasPrefix(raw, "tcp:"):
		hostPort := strings.TrimSpace(strings.TrimPrefix(raw, "tcp:"))
		if !strings.Contains(hostPort, ":") {
			return ScannerAddress{}, fmt.Errorf("clamav address %q needs host:port after \"tcp:\"", raw)
		}
		return ScannerAddress{Network: "tcp", Address: hostPort}, nil

	case strings.HasPrefix(raw, "/"):
		return ScannerAddress{Network: "unix", Address: raw}, nil

	default:
		return ScannerAddress{}, fmt.Errorf(
			"clamav address %q must be \"unix:/path/to/clamd.ctl\" or \"tcp:host:port\"", raw)
	}
}

// NewScannerForAddress builds the scanner an address describes.
func NewScannerForAddress(addr ScannerAddress) VirusScanner {
	if addr.Network == "tcp" {
		return NewClamAVScannerTCP(addr.Address)
	}
	return NewClamAVScanner(addr.Address)
}
