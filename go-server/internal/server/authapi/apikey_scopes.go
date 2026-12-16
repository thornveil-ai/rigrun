// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package authapi

import (
	"fmt"
	"sort"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/auth"
)

// grantableScopeNames is auth.GrantableScopes in a stable, readable order, for
// the refusal message. A refusal that names what IS available is the difference
// between an error and a homework assignment (WAVES.md).
func grantableScopeNames() []string {
	names := make([]string, 0, len(auth.GrantableScopes))
	for s := range auth.GrantableScopes {
		names = append(names, s)
	}
	sort.Strings(names)
	return names
}

// A key must never grant more than the caller who minted it holds.
//
// Two rules, landed in two passes. P0-20 stopped a non-administrator delegating
// an ADMIN scope; P1-28 made it general -- every requested scope must be one the
// caller already holds.
//
// handleCreateAPIKey passed req.Scopes straight through to CreateKey, and
// JWTAuthMiddleware maps a key scope of "admin" or "admin:*" onto role "admin".
// The create route is gated by RequireScopeOrAdmin("apikeys"), which is
// satisfied by an API key carrying the "apikeys" scope — so a limited machine
// credential could mint itself a second key with {"scopes":["admin"]} and come
// back as an administrator. Authentication was doing its job; authorization was
// simply not asked.
//
// This became reachable the moment API keys started working at all (P0-10).
// While the store was nil the whole feature answered "API key store not
// configured", which is the only reason it had never been exploitable.

// adminScopes are the scope values JWTAuthMiddleware turns into role "admin".
// Kept next to the check that guards them so the two cannot drift apart; if a
// third spelling is ever added to the middleware it must be added here too, and
// the test below fails if the middleware grows one this does not know about.
var adminScopes = map[string]bool{
	"admin":   true,
	"admin:*": true,
}

// callerScopes is the set of scopes the requester actually holds.
//
// An administrator holds everything: the role bypasses scope checks everywhere
// else (RequireScopeOrAdmin), so pretending otherwise here would only produce a
// rule that contradicts the rest of the system.
func callerScopes(claims *auth.RigRunClaims) map[string]bool {
	held := make(map[string]bool, len(claims.Perms)+1)
	for _, p := range claims.Perms {
		held[p] = true
	}
	if claims.Role == "admin" {
		held["admin"] = true
		held["admin:*"] = true
	}
	return held
}

// authorizeRequestedScopes returns the scopes a new key may carry, or an error
// if the caller is trying to hand out something it does not hold.
//
// P1-28 settled this as a SUBSET RULE. P0-20 guarded only the two admin
// spellings and left the general question open, on the reasoning that a
// resource scope like "chat:read" crosses no privilege boundary because the
// route's own scope gate still applies.
//
// Reading the middleware inverts that reasoning. JWTAuthMiddleware builds the
// claims for an API key as Perms: apiKey.Scopes
// (internal/server/auth_middleware.go), and RequireScope / RequireScopeOrAdmin
// decide by reading exactly that field. So the route's scope gate is not a
// second check the key must still survive -- it is the check the key's own
// scope list answers. A principal whose token carries Perms ["apikeys"] is
// refused 403 at RequireScope("chat:read") today; let it mint
// {"scopes":["chat:read"]} and the same gate opens for the same principal,
// because CreateKey binds the key to claims.Subject, the caller's own user id.
// Nothing downstream re-consults the user store, so the key stands as an
// authority in its own right. The capability is created out of nothing.
//
// It is also what P0-20's own acceptance sentence already asked for -- "a key
// never grants more than its creator held" -- which the admin-only rule met for
// exactly two spellings of one scope.
//
// Administrators are exempt, because the role bypasses RequireScopeOrAdmin
// everywhere else; see callerScopes. Refusing an administrator a scope they can
// already exercise directly would be theatre and would put this function at
// odds with the rest of the system.
//
// The legitimate case survives: someone holding "chat:read" may still mint a
// chat-scoped machine key. What stops working is minting a capability nobody
// granted you.
//
// When nothing is requested the key inherits the caller's non-administrative
// scopes. Silently minting an admin-equivalent key because an administrator
// left the field blank is the same escalation by a quieter route; an admin key
// has to be asked for by name.
func authorizeRequestedScopes(claims *auth.RigRunClaims, requested []string) ([]string, error) {
	if claims == nil {
		return nil, fmt.Errorf("no authenticated caller")
	}
	held := callerScopes(claims)
	callerIsAdmin := held["admin"]

	if len(requested) == 0 {
		inherited := make([]string, 0, len(claims.Perms))
		for _, p := range claims.Perms {
			if !adminScopes[p] {
				inherited = append(inherited, p)
			}
		}
		sort.Strings(inherited)
		return inherited, nil
	}

	granted := make([]string, 0, len(requested))
	for _, s := range requested {
		// P0-1160. MEMBERSHIP FIRST, and it binds administrators too.
		//
		// "you do not hold it" and "there is no such thing" are different
		// refusals, and only the first one was ever made. The subset rule below
		// answered the first for non-administrators and the administrator
		// bypass answered neither, so an administrator asking for "files:read"
		// got a 201 and a key that reads as narrowed to reading files while in
		// fact granting no file access at all -- fileapi's gate is
		// RequireScopeOrAdmin("files"), and "files:read" is not "files".
		//
		// A key that LOOKS narrowed and is not is the same failure shape as a
		// login that looks protected and is not. It is refused here, at the
		// point of asking, rather than minted and discovered later.
		if !auth.IsGrantableScope(s) {
			return nil, fmt.Errorf(
				"there is no scope named %q on this server; the scopes it can grant are %s",
				s, strings.Join(grantableScopeNames(), ", "))
		}
		if adminScopes[s] && !callerIsAdmin {
			return nil, fmt.Errorf("you cannot create a key with the %q scope because you are not an administrator", s)
		}
		if !callerIsAdmin && !held[s] {
			return nil, fmt.Errorf("you cannot create a key with the %q scope because you do not hold it", s)
		}
		granted = append(granted, s)
	}
	return granted, nil
}
