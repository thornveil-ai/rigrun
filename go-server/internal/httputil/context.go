// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"context"
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/auth"
)

// contextKey is a private type for context keys to avoid collisions.
type contextKey int

const (
	// ClaimsContextKey is the context key for storing JWT claims.
	ClaimsContextKey contextKey = iota
)

// WithClaims returns a new context with the given claims attached.
func WithClaims(ctx context.Context, claims *auth.RigRunClaims) context.Context {
	return context.WithValue(ctx, ClaimsContextKey, claims)
}

// ClaimsFromContext extracts JWT claims from the request context.
func ClaimsFromContext(ctx context.Context) *auth.RigRunClaims {
	claims, _ := ctx.Value(ClaimsContextKey).(*auth.RigRunClaims)
	return claims
}

// Unauthenticated is what this package answers "who is this?" with when the
// request carried no identity.
//
// P3-217. It used to be the string "anonymous", and that was the defect: a
// request with nobody behind it resolved to a CONCRETE PRINCIPAL, and the
// principal it resolved to was one that owns real conversations on disk.
// "anonymous" is a legacy owner value -- it is what every conversation saved
// before authentication existed was stamped with, and it is the first entry in
// chat.LegacyUnauthenticatedOwners. So the identity meaning "nobody" and the
// identity meaning "everything written before we had identities" were the same
// string, and an ownership comparison could not tell them apart.
//
// That equality is the shape behind P0-113 (a share ownership check that
// exempted "anonymous") and P0-124 (an unmarked conversation was shareable).
// Both were fixed at their own call sites; this is the root.
//
// The audit layer had already made this distinction and this package had not:
// internal/auditid refuses to name anybody it cannot identify, recording
// "-unknown-" and logging AU3_ATTRIBUTION_UNKNOWN. The value here follows that
// package's convention deliberately -- leading and trailing hyphens make it
// unusable as a real subject, because subjects in this product are UUIDs minted
// by auth.UserStore or an API key's owner id, and nothing on either path can
// produce a value shaped like this. auditid.Reserved covers it, so a credential
// that presents it anyway is downgraded to Unknown rather than laundered into
// the user column.
//
// WHAT THIS IS NOT. It is not a new owner. Nothing writes it into a stored
// UserID: every route that creates data sits behind the auth middleware, which
// supplies either a verified subject or, under -no-auth, "dev". It is
// deliberately NOT added to chat.LegacyUnauthenticatedOwners either -- adopting
// rows owned by this marker would be the migration silently re-owning data an
// absent identity wrote, which is the same mistake in the other direction.
//
// EXISTING DATA IS UNTOUCHED. Conversations and shares owned by "anonymous"
// keep that owner on disk and are still claimed at startup by
// ChatStore.AdoptLegacyConversations and ShareStore.AdoptLegacyShares, which
// match on the legacy list and not on this constant. What changes is that an
// unauthenticated request no longer answers to that name, so it can no longer
// match a legacy row those passes could not read.
const Unauthenticated = "-unauthenticated-"

// GetUserID extracts the user ID from the request context.
//
// Returns Unauthenticated when no claims are present. Prefer UserID for new
// code: it reports absence as absence rather than as a value shaped like a
// principal.
func GetUserID(r *http.Request) string {
	if id, ok := UserID(r); ok {
		return id
	}
	return Unauthenticated
}

// UserID is the honest form of GetUserID: it reports whether an identity was
// present at all, instead of folding absence into a string the caller then has
// to recognise.
//
// Ownership code should use this. ok == false means nobody authenticated, and a
// decision taken on that basis has to state what it does about it rather than
// compare a placeholder against stored data.
func UserID(r *http.Request) (string, bool) {
	if r == nil {
		return "", false
	}
	if claims := ClaimsFromContext(r.Context()); claims != nil && claims.Subject != "" {
		return claims.Subject, true
	}
	return "", false
}

// IsUnauthenticated reports whether id names nobody -- the marker above, or the
// empty string, which is the same absence spelled by a caller that dropped it.
func IsUnauthenticated(id string) bool {
	return id == "" || id == Unauthenticated
}
