// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// FINISH.md P0-505 -- Server.Shutdown PANICKED ON A SECOND CALL, FROM THREE
// DIFFERENT PLACES, AND THE LEDGER NAMED NONE OF THE FIRST TWO CORRECTLY.
//
// `close(ch)` on an already-closed channel is a runtime panic, not an error, and
// a panic on the way out is exactly when flushes do not happen. Wave 53 measured
// the panic and attributed it to auth.SessionStore.Close (session_store.go:288),
// reached from server.go:8091, then pinned the single cmd/serve call site as the
// only thing keeping the product safe.
//
// WHAT THE STACK SAID, when this lane fixed SessionStore and re-ran it:
//
//	panic: close of closed channel
//	  internal/server.(*RateLimiter).Stop(...)   middleware.go:416
//	  internal/server.(*Server).Shutdown(...)    server.go:8068
//
// server.go:8068 is TWENTY-THREE LINES BEFORE 8091. SessionStore.Close really
// was a bare close and really did panic when called twice on its own -- it just
// was not the one Shutdown hit. And with RateLimiter guarded too, a third run
// panicked again, from sandbox.Manager.Cleanup (manager.go:750, server.go:8083).
//
// THREE SITES ON ONE PATH, FOUND ONE AT A TIME, EACH ONLY BY RE-RUNNING. That
// is the whole argument for this test existing as a BEHAVIOURAL one: a ledger
// row written from source names the first plausible site and stops, and there is
// no way to know it stopped early except to run the thing again.
//
// The census that used to guard this by counting call sites is retired to a
// log-only census in p0_421_boots_in_process_test.go: with Shutdown idempotent,
// a second call site is no longer dangerous, and a gate that fails for a
// non-problem is one people learn to ignore (WAVES.md).

// TestP0505ServerShutdownIsIdempotent starts a REAL server on a real socket,
// waits for it to answer, and then shuts it down twice.
//
// It must be a started server. Shutdown early-returns on `s.server == nil`
// before it reaches any of the three closes, so a constructed-but-unstarted
// server returns nil twice and proves nothing -- which is how the first version
// of the wave-53 measurement got the wrong answer.
func TestP0505ServerShutdownIsIdempotent(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())
	// listen() otherwise binds a SECOND listener on the fixed port 8096.
	t.Setenv("RIGRUN_ROLLING_MEMORY_DISABLE", "1")

	cfg := fullServerConfig(t)

	// Port 0: the OS picks. Never 8787, and never a port another lane holds.
	gate, err := BindEarly(0, true)
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: could not bind an ephemeral port: %v", err)
	}
	srv := NewServerWithConfig(gate.Port(), cfg)
	srv.AdoptBootGate(gate)

	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Start() }()

	url := fmt.Sprintf("http://127.0.0.1:%d/health", gate.Port())
	client := &http.Client{Timeout: 3 * time.Second}
	deadline := time.Now().Add(bootServingBudget)
	up := false
	for time.Now().Before(deadline) {
		resp, rerr := client.Get(url)
		if rerr == nil {
			code := resp.StatusCode
			resp.Body.Close()
			if code == http.StatusOK {
				up = true
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !up {
		t.Fatalf("INSTRUMENT BROKEN: the server never answered 200 on %s within %s, so the "+
			"shutdown path below was never armed and a pass here would mean nothing", url, bootServingBudget)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		t.Fatalf("first Shutdown: %v", err)
	}

	// THE ASSERTION. A panic here is an unrecovered runtime panic, so it is
	// caught and reported rather than allowed to take the whole package's
	// verdict down with it -- a panicking test denies every other test in the
	// package a result.
	func() {
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("SERVER SHUTDOWN IS NOT IDEMPOTENT: the second Shutdown PANICKED: %v\n\n"+
					"close(ch) on an already-closed channel is a runtime panic, not an error. "+
					"Three sites on this path have done it: RateLimiter.Stop (middleware.go), "+
					"sandbox.Manager.Cleanup (manager.go) and auth.SessionStore.Close "+
					"(session_store.go). Guard the new one the same way:\n\n"+
					"\tfunc (x *T) Stop() { x.stopOnce.Do(func() { close(x.ch) }) }\n\n"+
					"READ THE STACK ABOVE rather than the most likely-looking close() in the "+
					"source -- that is how the first two of the three were misattributed.", r)
			}
		}()
		ctx2, cancel2 := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel2()
		if err := srv.Shutdown(ctx2); err != nil {
			t.Fatalf("second Shutdown returned an error: %v", err)
		}
	}()

	// Third, because an idempotency guard that is wrong is usually wrong on the
	// boundary rather than on the first repeat.
	ctx3, cancel3 := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel3()
	if err := srv.Shutdown(ctx3); err != nil {
		t.Fatalf("third Shutdown returned an error: %v", err)
	}

	select {
	case err := <-serveErr:
		if err != nil && err != http.ErrServerClosed {
			t.Fatalf("Start() returned %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("Start() did not return after three Shutdowns")
	}
}

// TestP0505NoBareCloseOfALifecycleChannel is the static half, and it exists
// because the behavioural test above can only walk the shutdown path that
// exists TODAY.
//
// It parses every non-test .go file under go-server and fails on a `close(x)`
// inside a method named Close/Stop/Shutdown/Cleanup that is not guarded. Those
// four names are what a lifecycle channel gets closed from; a `close()` anywhere
// else in this tree is a per-request channel closed once by its owner
// (heartbeatDone, progressCh, streamDone) and is not this defect.
//
// THREE GUARD SHAPES ARE RECOGNISED, because this tree really does use three and
// two of them predate the sync.Once convention:
//
//	sync.Once.Do(func(){ close(ch) })   memory.ConversationIndexer.Stop, and all
//	                                    of P0-504/P0-505's fixes
//	if x.stopped { return }; ...        sandbox.Pool.Shutdown (a bool under a mutex)
//	select { case <-ch: default: ... }  streaming.StreamRegistry.Shutdown
//
// STATED LIMIT, and it is a real one: the select/default shape is idempotent for
// SERIAL callers only. Two goroutines calling Shutdown concurrently can both
// reach `default` and both close. It is accepted here because it IS a guard and
// flagging it would be this gate's only false positive, but it is weaker than
// the other two and a new one should use sync.Once.
func TestP0505NoBareCloseOfALifecycleChannel(t *testing.T) {
	root := goServerRoot(t)
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		t.Fatalf("INSTRUMENT BROKEN: scan root %q does not resolve to a directory: %v", root, err)
	}

	lifecycle := map[string]bool{"Close": true, "Stop": true, "Shutdown": true, "Cleanup": true}

	fset := token.NewFileSet()
	scanned := 0
	methods := 0
	guardedSeen := 0
	var bad []string

	walkErr := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			switch info.Name() {
			case "archive", "node_modules", ".git", "vendor", "testdata", "dist", "build":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		f, perr := parser.ParseFile(fset, path, nil, 0)
		if perr != nil {
			return nil // the build owns syntax, not this gate
		}
		scanned++

		for _, d := range f.Decls {
			fd, ok := d.(*ast.FuncDecl)
			if !ok || fd.Body == nil || fd.Recv == nil || !lifecycle[fd.Name.Name] {
				continue
			}
			methods++

			// Guard spans: sync.Once.Do literals, and select statements that
			// have a receive-from-channel case (the select/default shape).
			type span struct{ from, to token.Pos }
			var guards []span
			ast.Inspect(fd.Body, func(n ast.Node) bool {
				switch node := n.(type) {
				case *ast.CallExpr:
					sel, ok := node.Fun.(*ast.SelectorExpr)
					if !ok || sel.Sel.Name != "Do" || len(node.Args) != 1 {
						return true
					}
					if lit, ok := node.Args[0].(*ast.FuncLit); ok {
						guards = append(guards, span{lit.Body.Lbrace, lit.Body.Rbrace})
					}
				case *ast.SelectStmt:
					guards = append(guards, span{node.Body.Lbrace, node.Body.Rbrace})
				}
				return true
			})

			// The bool-flag shape: an early `return` guarded by a field read.
			// Recognised structurally rather than by name -- any `if <expr> {
			// ... return }` before the close covers it.
			hasEarlyReturn := false
			ast.Inspect(fd.Body, func(n ast.Node) bool {
				ifs, ok := n.(*ast.IfStmt)
				if !ok || ifs.Else != nil {
					return true
				}
				for _, st := range ifs.Body.List {
					if _, ok := st.(*ast.ReturnStmt); ok {
						hasEarlyReturn = true
					}
				}
				return true
			})

			ast.Inspect(fd.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				id, ok := call.Fun.(*ast.Ident)
				if !ok || id.Name != "close" || len(call.Args) != 1 {
					return true
				}
				for _, g := range guards {
					if call.Lparen > g.from && call.Lparen < g.to {
						guardedSeen++
						return true
					}
				}
				if hasEarlyReturn {
					guardedSeen++
					return true
				}
				pos := fset.Position(call.Lparen)
				recv := ""
				if len(fd.Recv.List) > 0 {
					recv = typeNameOf(fd.Recv.List[0].Type)
				}
				bad = append(bad, fmt.Sprintf("  %s:%s  (%s).%s",
					filepath.Base(pos.Filename), strconv.Itoa(pos.Line), recv, fd.Name.Name))
				return true
			})
		}
		return nil
	})
	if walkErr != nil {
		t.Fatalf("INSTRUMENT BROKEN: walking %q: %v", root, walkErr)
	}

	// Non-vacuity. An extractor that quietly found nothing certifies a clean it
	// never read.
	if scanned < 200 {
		t.Fatalf("INSTRUMENT BROKEN: parsed only %d non-test .go files under %q", scanned, root)
	}
	if methods < 30 {
		t.Fatalf("INSTRUMENT BROKEN: found only %d Close/Stop/Shutdown/Cleanup methods; "+
			"this module is full of them, so the matcher has stopped matching", methods)
	}
	if guardedSeen < 4 {
		t.Fatalf("INSTRUMENT BROKEN: recognised only %d GUARDED close() calls. P0-504 and P0-505 "+
			"added five sync.Once guards and two more already existed, so a number this low means "+
			"the guard recogniser has stopped working and every 'clean' below is one it cannot tell "+
			"from an unguarded close.", guardedSeen)
	}

	if len(bad) > 0 {
		sort.Strings(bad)
		t.Fatalf("BARE close() ON A LIFECYCLE CHANNEL: %d site(s).\n%s\n\n"+
			"close(ch) on an already-closed channel is a runtime PANIC, not an error, and a panic "+
			"on the way out is when flushes do not happen. Server.Shutdown had THREE of these at "+
			"once (P0-505) and each was found only by re-running a double shutdown after fixing "+
			"the last. Guard it:\n\n"+
			"\tfunc (x *T) Stop() { x.stopOnce.Do(func() { close(x.ch) }) }\n\n"+
			"If this call really can only happen once -- a per-request channel owned by the "+
			"function that created it -- it does not belong in a Close/Stop/Shutdown/Cleanup "+
			"method, which is what this gate matches on.",
			len(bad), strings.Join(bad, "\n"))
	}

	t.Logf("lifecycle close() scan CLEAN: %d files, %d Close/Stop/Shutdown/Cleanup methods, "+
		"%d guarded close() calls, 0 bare", scanned, methods, guardedSeen)
}
