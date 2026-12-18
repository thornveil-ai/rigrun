// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"go/ast"
	"testing"
)

// P1-12 was not a bug in the indexer. Everything it needed existed:
// ServerConfig had a BackgroundIndexer field, Server assigned it, the vector
// store and the embedding service were both constructed here. The defect was
// that nothing in this file ever built one — memory.NewBackgroundIndexer had
// zero callers repo-wide — so conversations already on disk were never
// embedded and semantic memory only ever held facts from turns taken while the
// process was up.
//
// The behavioural tests live in internal/server, where a seeded old
// conversation is indexed and then found through POST /api/v1/memory/search.
// They cannot see this file: they construct an indexer and hand it in, so they
// would keep passing if this wiring went back to nothing. Same failure mode as
// P0-10, same remedy — the caller gets its own assertion.

// TestConversationIndexerIsConstructed asserts main.go builds one.
func TestConversationIndexerIsConstructed(t *testing.T) {
	_, file := mainFileAST(t)

	if !callsPackageFunc(file, "memory", "NewConversationIndexer") {
		t.Fatal("main.go never calls memory.NewConversationIndexer, so no conversation " +
			"indexer reaches the server and past conversations are not semantically " +
			"searchable. This is the P1-12 defect exactly.")
	}
}

// TestConversationIndexerReadsTheChatStore asserts the source is the store the
// server actually writes to.
//
// The dead constructor took a *storage.ConversationStore — the LEGACY store
// under ~/.rigrun/conversations, which holds 3 conversations on this machine
// while ~/.rigrun/chat holds 1,555. Wiring the wrong one would have produced
// an indexer that ran, reported success, and indexed almost nothing.
func TestConversationIndexerReadsTheChatStore(t *testing.T) {
	_, file := mainFileAST(t)

	if !callsPackageFunc(file, "memory", "NewChatStoreSource") {
		t.Fatal("main.go does not build the indexer over the chat store. The server writes " +
			"conversations to chat.ChatStore (~/.rigrun/chat); indexing anything else " +
			"silently indexes the wrong history.")
	}
}

// TestConversationIndexerReachesTheServer asserts the constructed indexer is
// handed to ServerConfig, not built and dropped.
func TestConversationIndexerReachesTheServer(t *testing.T) {
	_, file := mainFileAST(t)

	found := false
	ast.Inspect(file, func(n ast.Node) bool {
		kv, ok := n.(*ast.KeyValueExpr)
		if !ok {
			return true
		}
		key, ok := kv.Key.(*ast.Ident)
		if !ok || key.Name != "BackgroundIndexer" {
			return true
		}
		// A literal nil here is the P0-10 shape all over again.
		if ident, ok := kv.Value.(*ast.Ident); ok && ident.Name == "nil" {
			return true
		}
		found = true
		return false
	})

	if !found {
		t.Fatal("ServerConfig.BackgroundIndexer is unset or nil in main.go. The field exists " +
			"and Server assigns it to a struct member; without a value here that member " +
			"stays nil and the index endpoints answer 503 forever.")
	}
}

// callsPackageFunc reports whether the file contains a call to pkg.name.
func callsPackageFunc(file *ast.File, pkg, name string) bool {
	found := false
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != name {
			return true
		}
		ident, ok := sel.X.(*ast.Ident)
		if !ok || ident.Name != pkg {
			return true
		}
		found = true
		return false
	})
	return found
}
