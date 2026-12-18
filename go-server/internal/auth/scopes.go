// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

// ONE SCOPE VOCABULARY.
//
// FINISH.md P0-1160. `RigRunClaims.Perms` is a single field, and this product
// had been writing THREE disjoint vocabularies into it:
//
//	what the desktop OFFERS   chat:read, chat:write, models:read,
//	                          files:read, files:write
//	                          (APIKeyManager.tsx AVAILABLE_SCOPES)
//	what a login MINTS        read, write, and admin for an administrator
//	                          (authapi handleLogin; oauth.go; oidc.go)
//	what a ROUTE CONSULTS     admin, apikeys, files, tools
//	                          (RequireScope / RequireScopeOrAdmin)
//
// The first and third do not intersect at all. The consequences ran in both
// directions and the second is the dangerous one:
//
// A non-administrator who ticked ANY box got 403, because
// authorizeRequestedScopes checks the request against claims.Perms and a login
// never puts an OFFERED value there. And a user who ticked NOTHING got a key
// carrying the caller's own perms -- read and write -- which is BROADER than
// anything the checkboxes named, and nothing said so. A control that offers
// narrowing and silently widens is worse than no control.
//
// And an ADMINISTRATOR could mint `files:read` successfully, because the
// administrator bypass in authorizeRequestedScopes never asked whether such a
// scope exists. That key reads as narrowed to reading files and in fact opens
// every ungated route while granting no file access whatever: fileapi's gate
// is RequireScopeOrAdmin("files"), and "files:read" is not "files".
//
// This is the check-contract-enums shape -- one wire field, more than one
// vocabulary -- with the aggravating detail that the enum was UNREGISTERED, so
// the gate built to catch exactly this said nothing. It is registered now
// (VOCABULARIES['apikey.scope']), which is why this declaration is exported
// and why it must stay parseable as a plain map literal.
//
// MEMBERSHIP RULE, so that growing this list is a decision and not a habit: a
// string belongs here if some route gate consults it, or if some login path
// mints it into Perms. Nothing else is a scope; it is just a string somebody
// typed.
//
// Deliberately NOT a member: "admin:*". auth_middleware.go accepts it as an
// admin spelling on an existing key, and authapi.adminScopes guards it against
// delegation, but no code path has ever MINTED it. Accepting a spelling is not
// the same as being able to hand it out, and a vocabulary that lists it would
// make it grantable for the first time.
var GrantableScopes = map[string]bool{
	// Consulted by a route gate.
	"admin":   true, // server.go RequireScope("admin"); auth_middleware maps it to role admin
	"apikeys": true, // authapi: API key create and revoke
	"files":   true, // fileapi: upload, download, list, thumbnail, delete
	"tools":   true, // server.go tool execution; sandboxapi

	// Minted into Perms by a login path. Neither gates anything on its own --
	// they are what an ordinary account holds, and therefore the only thing an
	// ordinary account can delegate to a key.
	"read":  true, // handleLogin, oauth.go, oidc.go
	"write": true, // handleLogin, oauth.go, oidc.go

	// Minted for an administrator by the OIDC role mapping and by
	// user_store.go's permission derivation. No route consults it today; it is
	// listed because it reaches Perms, and a value that reaches Perms and is
	// not listed here would be refused on the create path while arriving
	// perfectly happily on the inherit path -- two answers to one question,
	// which is the defect this file exists to end.
	"manage_users": true,
}

// IsGrantableScope reports whether s is a scope this product can actually hand
// out. It is the membership half of authorizeRequestedScopes: "you do not hold
// it" and "there is no such thing" are different refusals and the caller is
// told which.
func IsGrantableScope(s string) bool {
	return GrantableScopes[s]
}
