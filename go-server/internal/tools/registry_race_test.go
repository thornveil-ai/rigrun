// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"sync"
	"testing"
)

// The registry decides whether a tool may run, and it was not safe to use from
// more than one goroutine.
//
// A grant is written from agentic request goroutines when a user clicks
// "always allow", while `GetPermissionWithParams` reads the grants and
// `overrides` on every tool call. Three plain maps, no mutex. A concurrent map
// read and write is not a subtle inconsistency in Go — it is a fatal runtime
// throw — and the value being raced on is a security decision.
//
// This test is only meaningful under `-race`; without it the scheduler usually
// hides the window. It is written to be run both ways deliberately: the plain
// run proves the registry still behaves correctly under concurrency, and the
// race run proves it is actually safe.
func TestRegistryIsSafeForConcurrentUse(t *testing.T) {
	r := NewRegistry()

	const goroutines = 8
	const iterations = 200

	var wg sync.WaitGroup
	start := make(chan struct{})

	// Writers: the "always allow" and override paths a request goroutine takes.
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			<-start
			for j := 0; j < iterations; j++ {
				if j%2 == 0 {
					_, _ = r.GrantAlwaysAllow("race-session", "Read", "race-call", 0)
				} else {
					r.RevokeAlwaysAllow("race-session", "Read")
				}
				r.SetPermissionOverride("Grep", PermissionAuto)
			}
		}(i)
	}

	// Readers: the permission check every tool call performs.
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for j := 0; j < iterations; j++ {
				_ = r.GetPermission("Read")
				_ = r.GetPermissionWithParams("Bash", map[string]interface{}{"command": "echo hi"})
				_ = r.IsAlwaysAllowedIn("race-session", "Read")
				_ = r.ActiveGrants()
				_ = r.NeedsPermission("Write")
				_ = r.Get("Glob")
				_ = r.All()
			}
		}()
	}

	close(start)
	wg.Wait()

	// The decision that must survive all of it: Bash is not auto-approved.
	// A registry that raced its way into a permissive answer would be worse
	// than one that crashed.
	if got := r.GetPermission("Bash"); got == PermissionAuto {
		t.Errorf("Bash resolved to PermissionAuto after concurrent access; a raced security decision is worse than a crash")
	}
}
