// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-504 -- FOUR SHUTDOWN PATHS IN THIS PACKAGE PANICKED ON A SECOND
// CALL, AND THE PRODUCT WAS SAFE ONLY BY ACCIDENT.
//
// `close(ch)` on an already-closed channel is a runtime panic, not an error.
// SessionStore.Close, RevocationSet.Close, MFARateLimiter.Stop and
// ResetTokenStore.Stop each did exactly that, bare. Measured on this branch
// before the fix:
//
//	PANIC CONFIRMED: second SessionStore.Close() panicked: close of closed channel
//	PANIC CONFIRMED: second RevocationSet.Close() panicked: close of closed channel
//
// SessionStore.Close is reached from Server.Shutdown, so a second Shutdown
// panicked the process. Nothing in cmd/serve calls Shutdown twice TODAY -- which
// is the whole point: "it has one caller" is a property of this week's code, and
// shutdown is exactly where a second call comes from (a signal handler plus a
// defer, a retried shutdown after a timeout, a test closing what a cleanup also
// closes). A graceful-shutdown path that panics is a defect independent of how
// many callers it currently has.
//
// TWO ASSERTIONS, DELIBERATELY. The behavioural test below proves the four calls
// are idempotent now. The SOURCE test proves nothing in this package has grown a
// FIFTH bare close() -- because the behavioural test can only cover the shutdown
// methods somebody remembered to list, and the defect's shape is that somebody
// did not.

func TestP0504ShutdownPathsAreIdempotent(t *testing.T) {
	t.Run("SessionStore.Close", func(t *testing.T) {
		store, err := NewSessionStore(filepath.Join(t.TempDir(), "sessions.json"))
		if err != nil {
			t.Fatalf("INSTRUMENT BROKEN: NewSessionStore: %v", err)
		}
		if err := store.Close(); err != nil {
			t.Fatalf("first Close: %v", err)
		}
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("SessionStore.Close() PANICKED on the second call: %v\n\n"+
					"close(ch) on a closed channel is a panic, not an error, and this method is "+
					"reached from Server.Shutdown. Guard it with a sync.Once.", r)
			}
		}()
		if err := store.Close(); err != nil {
			t.Fatalf("second Close returned an error: %v", err)
		}
		// Third, because a Once that is wrong is usually wrong on the boundary
		// rather than on the first repeat.
		if err := store.Close(); err != nil {
			t.Fatalf("third Close returned an error: %v", err)
		}
	})

	t.Run("RevocationSet.Close", func(t *testing.T) {
		r := NewRevocationSet()
		r.Close()
		defer func() {
			if p := recover(); p != nil {
				t.Fatalf("RevocationSet.Close() PANICKED on the second call: %v", p)
			}
		}()
		r.Close()
		r.Close()
	})

	t.Run("MFARateLimiter.Stop", func(t *testing.T) {
		rl := NewMFARateLimiter(3, time.Minute)
		rl.Stop()
		defer func() {
			if p := recover(); p != nil {
				t.Fatalf("MFARateLimiter.Stop() PANICKED on the second call: %v", p)
			}
		}()
		rl.Stop()
		rl.Stop()
	})

	t.Run("ResetTokenStore.Stop", func(t *testing.T) {
		s := NewResetTokenStore()
		s.Stop()
		defer func() {
			if p := recover(); p != nil {
				t.Fatalf("ResetTokenStore.Stop() PANICKED on the second call: %v", p)
			}
		}()
		s.Stop()
		s.Stop()
	})
}

// TestP0504NoBareCloseOfALifecycleChannel is the ratchet. It parses this
// package's own non-test sources and fails on any `close(x)` that is not inside
// a sync.Once.Do literal.
//
// WHY A SOURCE TEST AND NOT JUST FOUR MORE SUBTESTS: the four above cover the
// four shutdown methods that exist today. The defect was not that any one of
// them was written carelessly -- it was that the package had NO convention, so a
// fifth one written next month is written the same way and nothing notices. This
// is the convention, enforced.
//
// STATED LIMIT: it recognises exactly one guard, `sync.Once.Do(func(){ ... })`,
// because that is the one this package uses. A future author who guards a close
// with a boolean under a mutex will trip this test; that is a false positive and
// the right response is to teach this function that shape, not to delete it.
func TestP0504NoBareCloseOfALifecycleChannel(t *testing.T) {
	dir := "."
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: cannot read the package directory: %v", err)
	}

	fset := token.NewFileSet()
	scanned := 0
	var bad []string

	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		f, perr := parser.ParseFile(fset, filepath.Join(dir, e.Name()), nil, 0)
		if perr != nil {
			t.Fatalf("INSTRUMENT BROKEN: %s does not parse: %v", e.Name(), perr)
		}
		scanned++

		// Collect the position span of every sync.Once.Do(func(){...}) body, so
		// a close inside one can be recognised.
		type span struct{ from, to token.Pos }
		var guarded []span
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "Do" || len(call.Args) != 1 {
				return true
			}
			lit, ok := call.Args[0].(*ast.FuncLit)
			if !ok {
				return true
			}
			guarded = append(guarded, span{lit.Body.Lbrace, lit.Body.Rbrace})
			return true
		})

		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			id, ok := call.Fun.(*ast.Ident)
			if !ok || id.Name != "close" || len(call.Args) != 1 {
				return true
			}
			for _, g := range guarded {
				if call.Lparen > g.from && call.Lparen < g.to {
					return true
				}
			}
			pos := fset.Position(call.Lparen)
			bad = append(bad, "  "+filepath.Base(pos.Filename)+":"+strconv.Itoa(pos.Line))
			return true
		})
	}

	// Non-vacuity: an extractor that quietly parsed nothing certifies a clean it
	// never read.
	if scanned < 5 {
		t.Fatalf("INSTRUMENT BROKEN: parsed only %d non-test .go files in internal/auth", scanned)
	}
	if len(bad) > 0 {
		t.Fatalf("BARE close() ON A LIFECYCLE CHANNEL: %d site(s) in internal/auth.\n%s\n\n"+
			"close(ch) on an already-closed channel is a runtime PANIC, not an error. "+
			"Shutdown paths get called twice -- a signal handler and a defer, a retried "+
			"shutdown, a test closing what a cleanup also closes. Guard it:\n\n"+
			"\tfunc (x *T) Close() { x.closeOnce.Do(func() { close(x.ch) }) }\n\n"+
			"P0-504 found four of these at once, one of them on Server.Shutdown's path.",
			len(bad), strings.Join(bad, "\n"))
	}
}

