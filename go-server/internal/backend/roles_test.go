// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import "testing"

func TestRoleRegistrySetAndGet(t *testing.T) {
	reg := NewRoleRegistry()
	if err := reg.Set(RoleCoder, "http://127.0.0.1:8087", "qwen3.8-27b"); err != nil {
		t.Fatalf("Set: %v", err)
	}
	ep, ok := reg.Get(RoleCoder)
	if !ok {
		t.Fatal("coder not found after Set")
	}
	if ep.BaseURL != "http://127.0.0.1:8087" || ep.Model != "qwen3.8-27b" {
		t.Fatalf("round-trip mismatch: %+v", ep)
	}
}

// A URL copied out of a client config carries /v1; the HTTP clients append it
// themselves, so keeping it would produce /v1/v1/chat/completions.
func TestRoleRegistryNormalizesBaseURL(t *testing.T) {
	for _, in := range []string{
		"http://127.0.0.1:8087/v1",
		"http://127.0.0.1:8087/v1/",
		"http://127.0.0.1:8087/",
		"  http://127.0.0.1:8087  ",
	} {
		reg := NewRoleRegistry()
		if err := reg.Set(RoleCoder, in, "m"); err != nil {
			t.Fatalf("Set(%q): %v", in, err)
		}
		ep, _ := reg.Get(RoleCoder)
		if ep.BaseURL != "http://127.0.0.1:8087" {
			t.Errorf("Set(%q) → BaseURL %q, want http://127.0.0.1:8087", in, ep.BaseURL)
		}
	}
}

func TestRoleRegistryRejectsBadInput(t *testing.T) {
	reg := NewRoleRegistry()
	if err := reg.Set(Role("architect"), "http://x", "m"); err == nil {
		t.Error("unknown role accepted; the architect is cloud-side and must not be registerable as a local role")
	}
	if err := reg.Set(RoleCoder, "   ", "m"); err == nil {
		t.Error("empty base URL accepted")
	}
	if err := reg.Set(RoleCoder, "http://x", "  "); err == nil {
		t.Error("empty model accepted")
	}
	// A rejected Set must not leave a partial entry behind.
	if _, ok := reg.Get(RoleCoder); ok {
		t.Error("failed Set registered an endpoint anyway")
	}
}

// A one-model install is the ordinary case. Missing roles are reported, not
// invented.
func TestRoleRegistryCompleteRequiresAllThree(t *testing.T) {
	reg := NewRoleRegistry()
	if reg.Complete() {
		t.Error("empty registry reported complete")
	}
	_ = reg.Set(RoleCoder, "http://a", "m")
	_ = reg.Set(RoleVerifier, "http://b", "m")
	if reg.Complete() {
		t.Error("two of three roles reported complete")
	}
	_ = reg.Set(RoleBreaker, "http://c", "m")
	if !reg.Complete() {
		t.Error("all three roles reported incomplete")
	}
}

func TestRoleRegistryListIsCanonicallyOrdered(t *testing.T) {
	reg := NewRoleRegistry()
	// Insert out of order; map iteration must not leak into the output.
	_ = reg.Set(RoleBreaker, "http://c", "m")
	_ = reg.Set(RoleCoder, "http://a", "m")
	_ = reg.Set(RoleVerifier, "http://b", "m")

	got := reg.List()
	want := []Role{RoleCoder, RoleVerifier, RoleBreaker}
	if len(got) != len(want) {
		t.Fatalf("List len = %d, want %d", len(got), len(want))
	}
	for i, w := range want {
		if got[i].Role != w {
			t.Errorf("List[%d] = %q, want %q", i, got[i].Role, w)
		}
	}
}

// Half a role is worse than none: guessing the model name is how the verifier
// silently becomes a second coder.
func TestRoleRegistryFromEnvSkipsHalfConfiguredRoles(t *testing.T) {
	t.Setenv("RIGRUN_ROLE_CODER_URL", "http://127.0.0.1:8087")
	t.Setenv("RIGRUN_ROLE_CODER_MODEL", "qwen3.8-27b")
	// Verifier has a URL but no model — must be skipped entirely.
	t.Setenv("RIGRUN_ROLE_VERIFIER_URL", "http://127.0.0.1:8088")
	t.Setenv("RIGRUN_ROLE_VERIFIER_MODEL", "")
	t.Setenv("RIGRUN_ROLE_BREAKER_URL", "")
	t.Setenv("RIGRUN_ROLE_BREAKER_MODEL", "gemma-4-26b")

	reg := RoleRegistryFromEnv()
	if _, ok := reg.Get(RoleCoder); !ok {
		t.Error("fully configured coder was skipped")
	}
	if _, ok := reg.Get(RoleVerifier); ok {
		t.Error("verifier registered with no model name")
	}
	if _, ok := reg.Get(RoleBreaker); ok {
		t.Error("breaker registered with no URL")
	}
	if reg.Complete() {
		t.Error("partial env reported a complete stack")
	}
}
