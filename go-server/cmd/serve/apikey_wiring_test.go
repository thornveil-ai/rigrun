// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

// P0-10 was not a bug in the API key code. Every piece of it worked: the store
// hashed and persisted keys, the create handler minted them, and
// JWTAuthMiddleware had a branch to validate them. The defect was one argument
// in this file — `nil, // apiKeyStore (optional)` — which made the whole
// feature answer "API key store not configured" to every key it had just
// issued.
//
// The behavioural tests for that live in internal/server and
// internal/server/authapi, where a real key travels a real HTTP chain. They
// cannot see this file: they construct their own store and hand it in, so they
// would keep passing if this wiring reverted to nil. That is precisely the
// failure mode this repository keeps producing — complete, tested code with no
// live caller — so the caller gets its own assertion.
//
// This is a source-shape test, deliberately. It reads main.go's AST and checks
// that the key store reaches the two places that must receive it. It does not
// prove the store works; the other two packages do that. It proves this file
// still hands it over.

// mainFileAST parses main.go from the package under test.
func mainFileAST(t *testing.T) (*token.FileSet, *ast.File) {
	t.Helper()

	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "main.go", nil, parser.SkipObjectResolution)
	if err != nil {
		t.Fatalf("parse main.go: %v", err)
	}
	return fset, file
}

// TestAPIKeyStoreIsConstructed asserts the store is opened through the
// error-returning constructor rather than the one that cannot report failure.
func TestAPIKeyStoreIsConstructed(t *testing.T) {
	_, file := mainFileAST(t)

	found := false
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		pkg, ok := sel.X.(*ast.Ident)
		if !ok || pkg.Name != "auth" {
			return true
		}
		if sel.Sel.Name == "OpenAPIKeyStore" {
			found = true
		}
		return true
	})

	if !found {
		t.Fatal("main.go never calls auth.OpenAPIKeyStore; API keys cannot work without a store, " +
			"and NewAPIKeyStore cannot report that opening it failed")
	}
}

// TestAPIKeyStoreReachesTheAuthMiddleware asserts ServerConfig.APIKeyStore is
// set to something other than nil. Without it, JWTAuthMiddleware rejects every
// rr_live_ token with "API key store not configured".
func TestAPIKeyStoreReachesTheAuthMiddleware(t *testing.T) {
	_, file := mainFileAST(t)

	var value ast.Expr
	seen := false
	ast.Inspect(file, func(n ast.Node) bool {
		kv, ok := n.(*ast.KeyValueExpr)
		if !ok {
			return true
		}
		key, ok := kv.Key.(*ast.Ident)
		if !ok || key.Name != "APIKeyStore" {
			return true
		}
		seen = true
		value = kv.Value
		return true
	})

	if !seen {
		t.Fatal("ServerConfig in main.go sets no APIKeyStore field; " +
			"JWTAuthMiddleware will answer every API key with \"API key store not configured\"")
	}
	if ident, ok := value.(*ast.Ident); ok && ident.Name == "nil" {
		t.Fatal("ServerConfig.APIKeyStore is nil; that is the P0-10 defect exactly")
	}
}

// TestAPIKeyStoreReachesTheAuthService asserts the fifth argument of
// authapi.NewService — the apiKeyStore parameter — is not nil. Without it the
// create, list and revoke handlers all answer 500 "API key store not
// configured", so no key can be minted in the first place.
func TestAPIKeyStoreReachesTheAuthService(t *testing.T) {
	_, file := mainFileAST(t)

	// Parameter order is fixed by authapi.NewService's signature:
	// jwtService, userStore, revocationSet, refreshStore, apiKeyStore, ...
	const apiKeyStoreArg = 4

	found := false
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "NewService" {
			return true
		}
		pkg, ok := sel.X.(*ast.Ident)
		if !ok || pkg.Name != "authapi" {
			return true
		}
		found = true

		if len(call.Args) <= apiKeyStoreArg {
			t.Fatalf("authapi.NewService called with %d arguments; expected the API key store at position %d",
				len(call.Args), apiKeyStoreArg)
		}
		if ident, ok := call.Args[apiKeyStoreArg].(*ast.Ident); ok && ident.Name == "nil" {
			t.Fatal("authapi.NewService is passed nil for apiKeyStore; " +
				"every API key handler then returns \"API key store not configured\"")
		}
		return true
	})

	if !found {
		t.Fatal("main.go never calls authapi.NewService; the auth routes are not registered")
	}
}
