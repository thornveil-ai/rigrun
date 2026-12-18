// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// These two tests flip the process-wide offline switch, so they must not run
// in parallel with each other or with anything else in the package. Both were
// marked t.Parallel(), and on the first pull request to the public repository
// the "online" test ran while the "offline" one had the switch on and failed
// with "CRL fetch blocked (offline mode)". A serial test runs to completion
// while every parallel test in the package waits, which is what a global
// switch needs.

func TestFetchCRL_BlockedInOfflineMode(t *testing.T) {
	// Enable offline mode for this test
	offline.SetOfflineMode(true)
	t.Cleanup(func() {
		offline.SetOfflineMode(false)
	})

	// Attempt to fetch a CRL via HTTP — should be blocked by offline guard
	_, err := fetchCRL("https://crl.example.com/root.crl", 0)
	if err == nil {
		t.Fatal("expected error when fetching CRL in offline mode, got nil")
	}

	errMsg := err.Error()
	if !strings.Contains(errMsg, "offline mode") {
		t.Fatalf("expected error to mention 'offline mode', got: %s", errMsg)
	}
}

func TestFetchCRL_AllowedWhenOnline(t *testing.T) {
	// Ensure offline mode is disabled
	offline.SetOfflineMode(false)
	t.Cleanup(func() {
		offline.SetOfflineMode(false)
	})

	// Attempt to fetch a CRL from a non-existent URL — should fail with a
	// network error rather than an offline-mode block.
	_, err := fetchCRL("https://crl.invalid.example.com/nonexistent.crl", 0)
	if err == nil {
		// A network failure is expected (DNS resolution should fail),
		// but it should NOT be an offline-mode error.
		return
	}

	errMsg := err.Error()
	if strings.Contains(errMsg, "offline mode") {
		t.Fatalf("fetch should NOT be blocked by offline mode when online, got: %s", errMsg)
	}
}
