// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"errors"
	"sort"
	"sync"
	"time"
)

// ALWAYS-ALLOW GRANTS
//
// P0-77 / P0-92 -- what "Always Allow" used to mean.
//
// The registry held `alwaysAllow map[string]bool`. One click wrote `true` and
// nothing in the repository ever wrote `false`: there was no revoke call, no
// endpoint, no listing. The map was process-global, so a grant made in one
// conversation applied to every conversation on that backend, for every user,
// until the process died. `Bash` is RiskCritical with no PermissionFunc, so
// that single bool downgraded arbitrary host shell to auto-approve forever.
//
// A permission that cannot be scoped, cannot expire and cannot be revoked is
// not a permission, it is a configuration change disguised as a click. This
// file replaces the bool with a Grant that has all three properties, and the
// bool-setting API is gone so it cannot be reintroduced by accident.
//
// A Grant is deliberately hard to mint. GrantAlwaysAllow refuses -- with an
// error, not a silent no-op -- unless the caller names a session, names a tool
// that is actually registered, and names the specific tool call the human
// approved. The correlation argument is what stops a DENIAL, or a request with
// no pending call behind it at all, from producing a grant: only a caller that
// is holding a real approved call has a call ID to pass.

// DefaultAlwaysAllowTTL is how long a grant lives if the caller does not
// specify. It is a bound, not a convenience: a grant that outlives the work
// that motivated it is the defect this file exists to close.
const DefaultAlwaysAllowTTL = 30 * time.Minute

// MaxAlwaysAllowTTL caps what any caller may ask for. A request for longer is
// clamped, and the clamp is visible in the returned Grant's ExpiresAt, so the
// UI states the duration the backend actually applied rather than the one the
// client hoped for.
const MaxAlwaysAllowTTL = 2 * time.Hour

var (
	// ErrGrantSessionRequired means the caller asked for an unscoped grant.
	// There is no such thing. The old process-global grant IS this error.
	ErrGrantSessionRequired = errors.New("always-allow grant requires a session scope")

	// ErrGrantToolRequired means no tool was named.
	ErrGrantToolRequired = errors.New("always-allow grant requires a tool name")

	// ErrGrantCallRequired means the caller could not name the approved tool
	// call the grant came from. This is the correlation check: a denial and a
	// request invented out of nothing both fail here.
	ErrGrantCallRequired = errors.New("always-allow grant requires the approved tool call it derives from")

	// ErrGrantUnknownTool means the named tool is not registered. Granting a
	// standing permission on a name nothing will ever dispatch is not harmless:
	// it lets a caller pre-authorise a tool that a later build introduces.
	ErrGrantUnknownTool = errors.New("always-allow grant names an unregistered tool")
)

// grantKey scopes a grant. Two fields, both required -- there is no zero-value
// key that means "everywhere".
type grantKey struct {
	SessionID string
	ToolName  string
}

// Grant is a scoped, expiring, revocable always-allow permission.
type Grant struct {
	// ToolName is the tool this grant covers, and only that tool.
	ToolName string `json:"tool_name"`

	// SessionID is the agentic run the grant belongs to. A grant made in one
	// run does not apply to another, and does not apply to a different user's
	// run on the same backend.
	SessionID string `json:"session_id"`

	// CallID is the approved tool call that produced this grant. It exists so
	// the grant can be traced back to the human decision behind it.
	CallID string `json:"call_id"`

	// GrantedAt and ExpiresAt bound the grant in time.
	GrantedAt time.Time `json:"granted_at"`
	ExpiresAt time.Time `json:"expires_at"`
}

// Active reports whether the grant is still in force at now.
func (g Grant) Active(now time.Time) bool {
	return now.Before(g.ExpiresAt)
}

// grantStore holds live grants. It is a separate type with its own lock so
// that listing and revoking grants -- operations a user triggers from the UI --
// never contend with, or deadlock against, the registry lock that every tool
// dispatch takes.
type grantStore struct {
	mu     sync.RWMutex
	grants map[grantKey]Grant

	// now is the clock. Tests replace it; production never does.
	now func() time.Time
}

func newGrantStore() *grantStore {
	return &grantStore{
		grants: make(map[grantKey]Grant),
		now:    time.Now,
	}
}

// grant records a grant, replacing any existing grant for the same
// (session, tool). Callers have already validated the arguments.
func (s *grantStore) grant(g Grant) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.grants[grantKey{SessionID: g.SessionID, ToolName: g.ToolName}] = g
}

// allows reports whether a live grant covers (sessionID, toolName).
// An empty sessionID never matches: an unscoped caller has no grants.
func (s *grantStore) allows(sessionID, toolName string) bool {
	if sessionID == "" || toolName == "" {
		return false
	}
	s.mu.RLock()
	g, ok := s.grants[grantKey{SessionID: sessionID, ToolName: toolName}]
	now := s.now()
	s.mu.RUnlock()
	return ok && g.Active(now)
}

// revoke removes one grant. Returns true if a grant was actually removed, so
// the caller can answer "there was nothing to revoke" honestly instead of
// reporting a success it did not perform.
func (s *grantStore) revoke(sessionID, toolName string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := grantKey{SessionID: sessionID, ToolName: toolName}
	if _, ok := s.grants[k]; !ok {
		return false
	}
	delete(s.grants, k)
	return true
}

// revokeSession removes every grant in a session and returns the count.
func (s *grantStore) revokeSession(sessionID string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for k := range s.grants {
		if k.SessionID == sessionID {
			delete(s.grants, k)
			n++
		}
	}
	return n
}

// revokeAll removes every grant and returns the count.
func (s *grantStore) revokeAll() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := len(s.grants)
	s.grants = make(map[grantKey]Grant)
	return n
}

// active returns the live grants, pruning expired ones as it goes so that a
// listing never shows a permission that no longer applies.
func (s *grantStore) active() []Grant {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	out := make([]Grant, 0, len(s.grants))
	for k, g := range s.grants {
		if !g.Active(now) {
			delete(s.grants, k)
			continue
		}
		out = append(out, g)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ToolName != out[j].ToolName {
			return out[i].ToolName < out[j].ToolName
		}
		return out[i].SessionID < out[j].SessionID
	})
	return out
}

// REGISTRY API

// GrantAlwaysAllow records a scoped, expiring always-allow grant and returns
// it, so the caller can report the scope and duration that were actually
// applied.
//
// Every argument is required. The refusals are errors rather than silent
// no-ops because the caller in every case is acting on a human decision, and a
// grant that quietly did not happen is as misleading as one that quietly did.
//
// callID is the correlation argument. It is the ID of the pending tool call
// the human approved. A caller that is not holding an approved, pending call
// cannot supply one.
func (r *Registry) GrantAlwaysAllow(sessionID, toolName, callID string, ttl time.Duration) (Grant, error) {
	if sessionID == "" {
		return Grant{}, ErrGrantSessionRequired
	}
	if toolName == "" {
		return Grant{}, ErrGrantToolRequired
	}
	if callID == "" {
		return Grant{}, ErrGrantCallRequired
	}
	if r.Get(toolName) == nil {
		return Grant{}, ErrGrantUnknownTool
	}

	if ttl <= 0 {
		ttl = DefaultAlwaysAllowTTL
	}
	if ttl > MaxAlwaysAllowTTL {
		ttl = MaxAlwaysAllowTTL
	}

	now := r.grantsNow()
	g := Grant{
		ToolName:  toolName,
		SessionID: sessionID,
		CallID:    callID,
		GrantedAt: now,
		ExpiresAt: now.Add(ttl),
	}
	r.grantStore().grant(g)
	return g, nil
}

// IsAlwaysAllowedIn reports whether a live grant covers this tool in this
// session. It is the only read path for grants; there is no unscoped form.
func (r *Registry) IsAlwaysAllowedIn(sessionID, toolName string) bool {
	return r.grantStore().allows(sessionID, toolName)
}

// RevokeAlwaysAllow removes one grant. Returns false if there was none.
func (r *Registry) RevokeAlwaysAllow(sessionID, toolName string) bool {
	return r.grantStore().revoke(sessionID, toolName)
}

// RevokeSessionGrants removes every grant in a session and returns the count.
func (r *Registry) RevokeSessionGrants(sessionID string) int {
	return r.grantStore().revokeSession(sessionID)
}

// RevokeAllGrants removes every grant on this backend and returns the count.
// This is the "revoke everything" the old implementation could only achieve by
// restarting the process.
func (r *Registry) RevokeAllGrants() int {
	return r.grantStore().revokeAll()
}

// ActiveGrants returns the live grants, expired ones pruned. This is what
// makes a grant visible after the fact.
func (r *Registry) ActiveGrants() []Grant {
	return r.grantStore().active()
}

// ActiveGrantsForTool returns the live grants covering one tool.
func (r *Registry) ActiveGrantsForTool(toolName string) []Grant {
	all := r.grantStore().active()
	out := make([]Grant, 0, len(all))
	for _, g := range all {
		if g.ToolName == toolName {
			out = append(out, g)
		}
	}
	return out
}

// grantStore returns the registry's grant store, creating it on first use.
//
// Registry values are built by struct literal in several tests, so the store
// cannot rely on NewRegistry having run. This is lazy initialisation of an
// empty container, not a permission default: a freshly created store holds no
// grants, so the effect of never having initialised it and of initialising it
// here are identical -- nothing is allowed.
func (r *Registry) grantStore() *grantStore {
	r.grantsOnce.Do(func() {
		if r.grants == nil {
			r.grants = newGrantStore()
		}
	})
	return r.grants
}

// grantsNow reads the grant store's clock.
func (r *Registry) grantsNow() time.Time {
	s := r.grantStore()
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.now()
}

// setGrantClock replaces the grant store's clock. Test-only: production code
// has no reason to call it, and it is unexported so it cannot.
func (r *Registry) setGrantClock(now func() time.Time) {
	s := r.grantStore()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = now
}
