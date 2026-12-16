// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"
)

// Model roles for the local three-model stack.
//
// The stack is three DIFFERENT model families on one card, each doing a job the
// others are not asked to do:
//
//	CODER     writes the implementation against a spec
//	VERIFIER  judges the result against fixed criteria, blind to the coder's
//	          reasoning
//	BREAKER   tries to find inputs that satisfy the code and violate the spec
//
// Different FAMILIES is the load-bearing part. Three prompts against one model
// share one set of blind spots, and a model reviewing its own output is grading
// its own homework in a different font. Alibaba / Meta / Google fail
// differently, and that decorrelation is the only property here that cannot be
// bought with better prompting.
//
// Roles are resolved to endpoints at runtime rather than compiled in, because
// which model plays which role is a deployment decision — and on a single card
// it changes whenever the VRAM budget does.
type Role string

const (
	RoleCoder    Role = "coder"
	RoleVerifier Role = "verifier"
	RoleBreaker  Role = "breaker"
	// RoleTester writes tests from the specification and the API surface, never
	// having seen the implementation. Optional: when unconfigured the verifier
	// endpoint stands in, which preserves the blindness that matters even though
	// it shares a model.
	RoleTester Role = "tester"
)

// AllRoles is the canonical ordering, used for listing and validation.
// AllRoles is the canonical ordering of REQUIRED roles, used for listing and
// validation. RoleTester is deliberately absent: it is optional and falls back
// to the verifier, so requiring it would make every existing deployment report
// an incomplete stack.
var AllRoles = []Role{RoleCoder, RoleVerifier, RoleBreaker}

// KnownRoles is every role the server understands, required or not.
var KnownRoles = []Role{RoleCoder, RoleVerifier, RoleBreaker, RoleTester}

// Valid reports whether r is a role this server knows.
func (r Role) Valid() bool {
	for _, known := range KnownRoles {
		if r == known {
			return true
		}
	}
	return false
}

// RoleEndpoint is where a role's model actually lives.
type RoleEndpoint struct {
	Role Role
	// BaseURL is an OpenAI-compatible root, WITHOUT the /v1 suffix.
	BaseURL string
	// Model is the served model name to send in the request body. It has to
	// match what the server advertises: a mismatch is rejected upstream rather
	// than silently substituted.
	Model string
}

// RoleRegistry maps roles to endpoints.
//
// Empty is a valid state and means "no local stack configured" — callers must
// handle that rather than assume three models exist. A single-model install is
// the common case and must not be broken by this.
type RoleRegistry struct {
	mu        sync.RWMutex
	endpoints map[Role]RoleEndpoint
}

// NewRoleRegistry returns an empty registry.
func NewRoleRegistry() *RoleRegistry {
	return &RoleRegistry{endpoints: make(map[Role]RoleEndpoint)}
}

// Set registers (or replaces) a role's endpoint.
func (r *RoleRegistry) Set(role Role, baseURL, model string) error {
	if !role.Valid() {
		return fmt.Errorf("unknown role %q", role)
	}
	baseURL = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(baseURL), "/"))
	// Tolerate a trailing /v1 so a value copied from a client config still
	// works; the clients append it themselves.
	baseURL = strings.TrimSuffix(baseURL, "/v1")
	if baseURL == "" {
		return fmt.Errorf("role %q: empty base URL", role)
	}
	if strings.TrimSpace(model) == "" {
		return fmt.Errorf("role %q: empty model name", role)
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	r.endpoints[role] = RoleEndpoint{Role: role, BaseURL: baseURL, Model: strings.TrimSpace(model)}
	return nil
}

// Get returns the endpoint for a role.
//
// The ok=false case is not an error condition — it is the ordinary state of a
// machine running one model. Callers decide whether the absence is fatal.
func (r *RoleRegistry) Get(role Role) (RoleEndpoint, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	ep, ok := r.endpoints[role]
	return ep, ok
}

// List returns configured endpoints in canonical role order.
func (r *RoleRegistry) List() []RoleEndpoint {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]RoleEndpoint, 0, len(r.endpoints))
	for _, role := range AllRoles {
		if ep, ok := r.endpoints[role]; ok {
			out = append(out, ep)
		}
	}
	// Any role added later without updating AllRoles still surfaces, sorted,
	// rather than vanishing from the listing.
	if len(out) != len(r.endpoints) {
		seen := make(map[Role]bool, len(out))
		for _, ep := range out {
			seen[ep.Role] = true
		}
		extra := make([]RoleEndpoint, 0)
		for role, ep := range r.endpoints {
			if !seen[role] {
				extra = append(extra, ep)
			}
		}
		sort.Slice(extra, func(i, j int) bool { return extra[i].Role < extra[j].Role })
		out = append(out, extra...)
	}
	return out
}

// Complete reports whether all three roles are configured — i.e. whether the
// full verification loop can run. A partial stack can still serve chat.
func (r *RoleRegistry) Complete() bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, role := range AllRoles {
		if _, ok := r.endpoints[role]; !ok {
			return false
		}
	}
	return true
}

// RoleRegistryFromEnv builds a registry from the environment.
//
//	RIGRUN_ROLE_CODER_URL      / RIGRUN_ROLE_CODER_MODEL
//	RIGRUN_ROLE_VERIFIER_URL   / RIGRUN_ROLE_VERIFIER_MODEL
//	RIGRUN_ROLE_BREAKER_URL    / RIGRUN_ROLE_BREAKER_MODEL
//
// A role is registered only when BOTH variables are present. Half-configured
// roles are skipped rather than guessed: defaulting the model name to whatever
// the endpoint happens to serve first is how a verifier silently ends up being
// the coder, which destroys the independence the stack exists for.
func RoleRegistryFromEnv() *RoleRegistry {
	reg := NewRoleRegistry()
	for _, role := range AllRoles {
		prefix := "RIGRUN_ROLE_" + strings.ToUpper(string(role))
		url := os.Getenv(prefix + "_URL")
		model := os.Getenv(prefix + "_MODEL")
		if url == "" || model == "" {
			continue
		}
		// Set only fails on values we just checked are non-empty; a malformed
		// pair is skipped rather than aborting the whole registry.
		_ = reg.Set(role, url, model)
	}

	// Nothing configured? Point every role at the model the user already has.
	//
	// The three-model stack is the good configuration, not the required one.
	// What makes this system work is role SEPARATION — the test author never
	// sees the implementation, the verifier never sees the coder's reasoning,
	// the breaker's claims get executed — and none of that needs three sets of
	// weights. It needs three prompts and three fresh contexts.
	//
	// Requiring them was the difference between a product and a demo. A new
	// install pulls one model through onboarding, chats happily, and then
	// answers "no roles configured — set RIGRUN_ROLE_CODER_URL" the moment
	// anyone turns on Build. That is not a setup step, it is a wall, and the
	// panel that reports it has no way to fix it.
	//
	// One model doing all four jobs is measurably weaker than three specialists
	// and enormously better than a feature nobody can switch on. Anyone with the
	// hardware can still split the roles by setting the variables above; this is
	// only what happens when they have not.
	if len(reg.List()) == 0 {
		cfg := ConfigFromEnv()
		url, model := cfg.BaseURL, cfg.DefaultModel
		if strings.TrimSpace(url) != "" && strings.TrimSpace(model) != "" {
			for _, role := range KnownRoles {
				_ = reg.Set(role, url, model)
			}
		}
	}
	return reg
}

// IsKnownRole reports whether a role name is one this package serves.
//
// Used to reject a typo at the API boundary rather than storing it. A role named
// "verifer" that is silently accepted becomes a stack that reports itself
// complete and has no verifier.
func IsKnownRole(r Role) bool {
	for _, known := range KnownRoles {
		if known == r {
			return true
		}
	}
	return false
}
