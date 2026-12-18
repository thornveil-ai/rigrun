// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

// TestMainWiresDatasetBuilderTurnResolver guarantees cmd/serve/main.go attaches
// server.NewChatTurnResolver(chatService) via WithTurnResolver when building
// datasetBuilder, so rated answers resolve from the encrypted chat store in
// real server deployments without storing chat text in plain SQLite feedback.db.
func TestMainWiresDatasetBuilderTurnResolver(t *testing.T) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "main.go", nil, 0)
	if err != nil {
		t.Fatalf("parse main.go: %v", err)
	}

	found := false
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "WithTurnResolver" {
			return true
		}
		if len(call.Args) == 1 {
			if argCall, ok := call.Args[0].(*ast.CallExpr); ok {
				if argSel, ok := argCall.Fun.(*ast.SelectorExpr); ok && argSel.Sel.Name == "NewChatTurnResolver" {
					found = true
					return false
				}
			}
		}
		return true
	})

	if !found {
		t.Fatal("main.go never calls training.NewDatasetBuilder(...).WithTurnResolver(server.NewChatTurnResolver(chatService))")
	}
}
