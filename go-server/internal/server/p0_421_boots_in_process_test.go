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
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/memory"
	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/sandbox"
	"github.com/thornveil-ai/rigrun/internal/storage"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// FINISH.md P0-421 -- SOMETHING FAST MUST START A REAL SERVER ON EVERY RUN.
//
// Wave 52's deadlock ([[P0-420]]) was caught by a lane that built a packaged
// installer and watched it hang: 181,145 ms still at BOOT_PHASE |
// building-routes, against ~2,400 ms on a build cut before the regression.
// That is a four-minute e2e nobody runs while iterating. It is not an
// instrument; it is luck.
//
// [[P0-420]]'s static gate closes the NARROW class -- a lock held across a call
// that takes it. It does not close the general one. A constructor branch that
// blocks on a network dial, a file lock, or a slow config.Load stalls startup
// in exactly the same way, and every static check and every suite stays green.
// The only thing that distinguishes "the server starts" from "the server does
// not start" is starting one.
//
// So this file boots a real Server in-process, on the real BootGate, with a
// config populated from the real caller's field list, under a hard timeout --
// and it runs in `go test ./internal/server/`, which is the loop.
//
// ---------------------------------------------------------------------------
// WHY THE FIELD LIST IS DERIVED AND NOT WRITTEN DOWN
// ---------------------------------------------------------------------------
// This is the load-bearing decision, and getting it wrong reproduces the exact
// hole being closed. The suite already had 40-odd tests calling
// NewServerWithConfig; every one of them passed a config with a handful of
// fields, and NOT ONE passed a WhisperConfig. cmd/serve is the only non-test
// caller that populates it, so the covered path and the shipped path were
// different paths, and the covered one worked.
//
// A hand-written list of "the important fields" goes stale the first time
// somebody adds one -- which is precisely how WhisperConfig got in: it was the
// 43rd field of a 42-field literal. So the required set is PARSED OUT OF
// cmd/serve/main.go, and the config this test builds is checked against it by
// reflection. Add a field to the literal in cmd/serve and this test names it
// and fails until the boot config sets it too. That is [[P3-361]]'s
// cross-module shape: a test that reads the other module and fails when the
// assumption expires.
//
// ---------------------------------------------------------------------------
// WHAT IS REAL HERE AND WHAT IS NOT, STATED RATHER THAN IMPLIED
// ---------------------------------------------------------------------------
// REAL: the BootGate and its listener, the phase marks, NewServerWithConfig,
// buildHandler, the whole middleware chain, Start, the handler promotion, a
// live HTTP request over a real socket, and Shutdown. Every store is a real
// store on a real temp directory.
//
// NOT REAL, and each is named with its reason:
//   - The model backends are backend.NewMockBackend(). A boot test that needs a
//     model server is a test that does not run.
//   - PATH is emptied so sandbox.NewManager's `docker info` probe fails in
//     microseconds instead of depending on whether Docker Desktop is up on this
//     machine. That is the established shape in this package
//     (codegen_classification_test.go:57). Docker's presence must not decide
//     whether the boot gate is fast.
//   - RIGRUN_ROLLING_MEMORY_DISABLE is set, because listen() otherwise binds a
//     SECOND listener on the fixed port 8096, and a test may not take a fixed
//     port out from under a live server on this box.
//
// THE FAILURE MESSAGE IS THE POINT. A hang must fail as "the server did not
// finish starting", naming the last BOOT_PHASE it reached -- not as an opaque
// `panic: test timed out` with no attribution. The product already publishes
// that phase; this test reads it out of the same gate the desktop polls.

// bootConstructorBudget is how long NewServerWithConfig may take.
//
// It is generous on purpose: the number that matters is not the threshold but
// the DISTANCE to it. A healthy constructor returns in single-digit
// milliseconds and a deadlocked one never returns, so anything between 1 s and
// a minute separates them equally well -- and a tight bound would turn a busy
// CI box into a false failure, which is how a gate gets marked flaky and
// skipped.
const bootConstructorBudget = 20 * time.Second

// bootServingBudget is how long the whole boot has to answer an HTTP request on
// its own socket.
const bootServingBudget = 45 * time.Second

// ---------------------------------------------------------------------------
// The config the real caller builds
// ---------------------------------------------------------------------------

// fullServerConfig builds a ServerConfig with every field cmd/serve populates,
// using real implementations wherever one can be had from a temp directory.
func fullServerConfig(t *testing.T) ServerConfig {
	t.Helper()

	// sandbox.NewManager shells out to `docker info` with a 5 s timeout at
	// CONSTRUCTION time. With no PATH the lookup fails immediately, so the
	// probe is deterministic and the manager reports unavailable -- which is
	// also what it reports on the majority of user machines.
	t.Setenv("PATH", "")

	vectorStore, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("vector store: %v", err)
	}
	embed := memory.NewEmbeddingServiceWithGenerator(bagOfWordsEmbedder{}, memory.DefaultEmbeddingConfig())

	chatStore, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}
	indexer, err := memory.NewConversationIndexer(
		memory.NewChatStoreSource(chatStore), embed, vectorStore,
		memory.IndexerConfig{
			Enabled:    true,
			Interval:   time.Hour,
			StartDelay: time.Hour,
			BatchSize:  memory.DefaultIndexBatch,
			ChunkChars: memory.DefaultIndexChunkChars,
			StateDir:   t.TempDir(),
		})
	if err != nil {
		t.Fatalf("conversation indexer: %v", err)
	}

	convStore, err := storage.NewConversationStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("conversation store: %v", err)
	}
	templateStore, err := chat.NewFileTemplateStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("template store: %v", err)
	}
	shareStore, err := storage.NewShareStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("share store: %v", err)
	}
	templateStoreV1, err := storage.NewTemplateStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("template store v1: %v", err)
	}
	skillsStore, err := storage.NewSkillStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("skill store: %v", err)
	}
	fileStore, err := files.NewFileMetadataStore(t.TempDir())
	if err != nil {
		t.Fatalf("file metadata store: %v", err)
	}
	sessionStore, err := auth.NewSessionStore(filepath.Join(t.TempDir(), "sessions.json"))
	if err != nil {
		t.Fatalf("session store: %v", err)
	}
	// auth.SessionStore.Close() IS idempotent now (P0-504), so this cleanup can
	// simply close and report. It previously needed a narrow recover around the
	// one panic it had measured -- "close of closed channel", because
	// session_store.go:288 did a bare close(s.done) and Server.Shutdown closes
	// the session store it was handed, so the cleanup could be beaten to it.
	//
	// The recover is gone rather than kept "just in case" on purpose: a recover
	// left in place after its cause is fixed silently absorbs the NEXT panic
	// that happens to carry the same message, and this test is the only one in
	// the suite that builds a server owning a session store AND starts it.
	// A real crash in Close -- a failed persist, a nil map -- must now surface.
	t.Cleanup(func() {
		if err := sessionStore.Close(); err != nil {
			t.Errorf("session store Close during cleanup: %v", err)
		}
	})

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{Issuer: "rigrun-boot-test", AccessTokenTTL: time.Hour})
	if err != nil {
		t.Fatalf("jwt service: %v", err)
	}
	revocationSet := auth.NewRevocationSet()
	t.Cleanup(revocationSet.Close)

	apiKeyStore, err := auth.OpenAPIKeyStore(filepath.Join(t.TempDir(), "auth", "apikeys.json"), nil)
	if err != nil {
		t.Fatalf("api key store: %v", err)
	}

	streamMetrics := streaming.NewStreamMetrics()
	streamRegistry := streaming.NewStreamRegistry(streamMetrics)

	projectStore, err := storage.NewProjectStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("project store: %v", err)
	}
	projectDocStore, err := storage.NewProjectDocumentStore(t.TempDir())
	if err != nil {
		t.Fatalf("project document store: %v", err)
	}
	researchStore, err := storage.NewResearchSessionStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("research session store: %v", err)
	}
	toolSettingsStore, err := storage.NewToolSettingsStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("tool settings store: %v", err)
	}

	sandboxMgr := sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(sandboxMgr.Cleanup)
	sandboxPool := sandbox.NewPool(sandboxMgr, 1)
	t.Cleanup(sandboxPool.Shutdown)

	health := router.NewHealthMonitor("", false, 0)
	engine, err := router.NewEngine(health, router.NewBudgetTracker(0, ""), router.EngineConfig{SliderPosition: 0.5})
	if err != nil {
		t.Fatalf("routing engine: %v", err)
	}

	return ServerConfig{
		RoutingEngine:        engine,
		VectorStore:          vectorStore,
		EmbeddingService:     embed,
		BackgroundIndexer:    indexer,
		Backend:              backend.NewMockBackend(),
		CloudClient:          cloud.NewOpenRouterClient("boot-test-key-never-sent"),
		ConversationStore:    convStore,
		ChatService:          chat.NewService(chatStore),
		TemplateStore:        templateStore,
		ShareStore:           shareStore,
		TemplateStoreV1:      templateStoreV1,
		SkillsStore:          skillsStore,
		FileStore:            fileStore,
		FileStoragePath:      t.TempDir(),
		SessionStore:         sessionStore,
		JWTService:           jwtSvc,
		RevocationSet:        revocationSet,
		APIKeyStore:          apiKeyStore,
		StreamRegistry:       streamRegistry,
		StreamMetrics:        streamMetrics,
		ProjectStore:         projectStore,
		ProjectDocStore:      projectDocStore,
		ResearchSessionStore: researchStore,
		ToolSettingsStore:    toolSettingsStore,
		SandboxManager:       sandboxMgr,
		SandboxPool:          sandboxPool,
		ClassifierSlot:       NewClassifierSlot(nil),
		VisionBackend:        backend.NewMockBackend(),
		VisionModel:          "boot-test-vision",
		SglangBackend:        backend.NewMockBackend(),
		ChatBackendStatus:    NewChatBackendStatus("http://127.0.0.1:1", "boot-test-model"),
		WhisperConfig:        runnableWhisper(t),
	}
}

// ---------------------------------------------------------------------------
// The derivation
// ---------------------------------------------------------------------------

// fieldsCmdServePopulates parses cmd/serve/main.go and returns the field names
// of every `server.ServerConfig{...}` literal it builds.
//
// Fail-closed: no literal, or a literal with implausibly few fields, is an
// INSTRUMENT failure and not a pass. A derivation that quietly resolves to the
// empty set certifies a coverage it never measured.
func fieldsCmdServePopulates(t *testing.T) map[string]string {
	t.Helper()

	path := filepath.Join(goServerRoot(t), "cmd", "serve", "main.go")
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("INSTRUMENT BROKEN: the reference caller %q is not on disk: %v", path, err)
	}
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, path, nil, 0)
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: parsing %q: %v", path, err)
	}

	out := map[string]string{}
	ast.Inspect(f, func(n ast.Node) bool {
		cl, ok := n.(*ast.CompositeLit)
		if !ok {
			return true
		}
		sel, ok := cl.Type.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "ServerConfig" {
			return true
		}
		pkg, ok := sel.X.(*ast.Ident)
		if !ok || pkg.Name != "server" {
			return true
		}
		for _, elt := range cl.Elts {
			kv, ok := elt.(*ast.KeyValueExpr)
			if !ok {
				continue
			}
			key, ok := kv.Key.(*ast.Ident)
			if !ok {
				continue
			}
			out[key.Name] = fmt.Sprintf("main.go:%d", fset.Position(kv.Pos()).Line)
		}
		return true
	})

	if len(out) < 25 {
		t.Fatalf("INSTRUMENT BROKEN: found only %d fields in cmd/serve's server.ServerConfig literal "+
			"(%v). Either the literal moved, or the extractor stopped matching it -- and an empty "+
			"required set would make the coverage assertion below pass without measuring anything.",
			len(out), out)
	}
	return out
}

// TestServerShutdownProductCallSiteCensus counts the non-test callers of
// Server.Shutdown. It USED TO BE A SAFETY GATE and it is now only a census, and
// the reason is worth keeping because the original reasoning was wrong twice.
//
// WHAT IT ASSERTED (wave 53): Server.Shutdown is not idempotent -- a second call
// on a STARTED server panics with "close of closed channel" -- so the fact that
// cmd/serve has exactly one call site was the only thing keeping the product
// from crashing on the way out. The count was therefore load-bearing and the
// test failed if it ever became two.
//
// WHAT WAS ACTUALLY TRUE (wave 54B, P0-505). The panic was real. The ATTRIBUTION
// was not, and the count was not the only thing standing in the way:
//
//   - The row blamed auth.SessionStore.Close (session_store.go:288), reached
//     from server.go:8091. The stack disagreed: the panic came from
//     server.RateLimiter.Stop (middleware.go:416) at server.go:8068 -- TWENTY-
//     THREE LINES EARLIER. SessionStore.Close was a real bare close and did
//     panic when called twice directly, but Shutdown never reached it.
//   - Guarding both, a second Shutdown panicked a THIRD time, in
//     sandbox.Manager.Cleanup (manager.go:750) at server.go:8083.
//
// Three independent bare closes on one path. The lesson is one line: READ THE
// STACK, NOT THE ROW -- the row was written from source, and source-reading
// found the first plausible site and stopped.
//
// All three are guarded with sync.Once now, so Shutdown IS idempotent and the
// count is no longer load-bearing. Asserting it would be a gate that fails for a
// non-problem, which WAVES.md is explicit about: a gate that is usually red for
// no reason is one people learn to ignore. THE REAL PROPERTY IS NOW ASSERTED
// DIRECTLY, against a started server, by
// TestP0505ServerShutdownIsIdempotent in p0_505_shutdown_is_idempotent_test.go.
// This one reports what it sees and fails only if the scan is broken.
func TestServerShutdownProductCallSiteCensus(t *testing.T) {
	root := goServerRoot(t)
	fset := token.NewFileSet()
	var sites []string
	scanned := 0

	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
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
			return nil
		}
		scanned++

		// Which identifiers in this file hold a *Server.
		servers := map[string]bool{}
		ast.Inspect(f, func(n ast.Node) bool {
			as, ok := n.(*ast.AssignStmt)
			if !ok || len(as.Lhs) != 1 || len(as.Rhs) != 1 {
				return true
			}
			call, ok := as.Rhs[0].(*ast.CallExpr)
			if !ok {
				return true
			}
			name := ""
			switch fn := call.Fun.(type) {
			case *ast.Ident:
				name = fn.Name
			case *ast.SelectorExpr:
				name = fn.Sel.Name
			}
			if name != "NewServer" && name != "NewServerWithConfig" {
				return true
			}
			if lhs, ok := as.Lhs[0].(*ast.Ident); ok {
				servers[lhs.Name] = true
			}
			return true
		})
		if len(servers) == 0 {
			return nil
		}

		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "Shutdown" {
				return true
			}
			base, ok := sel.X.(*ast.Ident)
			if !ok || !servers[base.Name] {
				return true
			}
			rel, rerr := filepath.Rel(root, path)
			if rerr != nil {
				rel = path
			}
			sites = append(sites, fmt.Sprintf("%s:%d", filepath.ToSlash(rel), fset.Position(call.Pos()).Line))
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: walking %q: %v", root, err)
	}
	if scanned < 200 {
		t.Fatalf("INSTRUMENT BROKEN: scanned only %d non-test .go files", scanned)
	}
	sort.Strings(sites)

	// A census with nothing in it is a broken scan, not a clean tree: cmd/serve
	// calls Shutdown and always has.
	if len(sites) == 0 {
		t.Fatalf("INSTRUMENT BROKEN: found ZERO non-test callers of Server.Shutdown across %d files. "+
			"cmd/serve/main.go has always had one, so the walk or the matcher has stopped working "+
			"and this test is reporting a clean it never measured.", scanned)
	}
	t.Logf("Server.Shutdown has %d product call site(s) (%d files scanned): %s. "+
		"The count is NO LONGER load-bearing -- Shutdown is idempotent as of P0-505; see "+
		"TestP0505ServerShutdownIsIdempotent.", len(sites), scanned, strings.Join(sites, ", "))
}

// TestCmdServeIsStillTheOnlyConstructorCallerTheBootTestDerivesFrom pins the
// assumption the derivation rests on.
//
// fieldsCmdServePopulates reads ONE file. If a second non-test caller of
// NewServerWithConfig appears and populates a field cmd/serve does not, the
// coverage test above would stay green while the new caller's branches went
// untested -- the same hole, one level up. So the assumption is asserted rather
// than believed: exactly one non-test call site, and it is cmd/serve.
//
// If this fails because a legitimate second caller was added, the fix is to
// widen fieldsCmdServePopulates to the union of all non-test callers, not to
// delete this test.
func TestCmdServeIsStillTheOnlyConstructorCallerTheBootTestDerivesFrom(t *testing.T) {
	root := goServerRoot(t)
	fset := token.NewFileSet()
	var sites []string
	scanned := 0

	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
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
			return nil
		}
		scanned++
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			name := ""
			switch fn := call.Fun.(type) {
			case *ast.Ident:
				name = fn.Name
			case *ast.SelectorExpr:
				name = fn.Sel.Name
			}
			if name != "NewServerWithConfig" {
				return true
			}
			rel, rerr := filepath.Rel(root, path)
			if rerr != nil {
				rel = path
			}
			sites = append(sites, fmt.Sprintf("%s:%d", filepath.ToSlash(rel), fset.Position(call.Pos()).Line))
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: walking %q: %v", root, err)
	}
	if scanned < 200 {
		t.Fatalf("INSTRUMENT BROKEN: scanned only %d non-test .go files", scanned)
	}
	sort.Strings(sites)

	if len(sites) != 1 || !strings.HasPrefix(sites[0], "cmd/serve/main.go:") {
		t.Fatalf("THE BOOT TEST DERIVES ITS CONFIG FROM ONE FILE, AND THAT IS NO LONGER SAFE.\n\n"+
			"Non-test callers of NewServerWithConfig: %v\n\n"+
			"fieldsCmdServePopulates reads only cmd/serve/main.go. A second production caller can "+
			"populate a field cmd/serve does not, and the coverage assertion would stay green while "+
			"that caller's constructor branches went untested -- which is the Wave 52 hole one level "+
			"up. Widen fieldsCmdServePopulates to the union of these call sites.", sites)
	}
	t.Logf("NewServerWithConfig has exactly one non-test caller: %s (%d files scanned)", sites[0], scanned)
}

// TestInProcessBootConfigCoversEveryFieldCmdServeSets is the anti-staleness
// half, and it is a separate test so that adding a field to cmd/serve fails
// with the FIELD NAME rather than with a boot timeout.
func TestInProcessBootConfigCoversEveryFieldCmdServeSets(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	required := fieldsCmdServePopulates(t)
	cfg := fullServerConfig(t)

	v := reflect.ValueOf(cfg)
	ty := v.Type()
	known := map[string]bool{}
	populated := map[string]bool{}
	for i := 0; i < ty.NumField(); i++ {
		name := ty.Field(i).Name
		known[name] = true
		if !v.Field(i).IsZero() {
			populated[name] = true
		}
	}

	var missing, unknown []string
	for name, where := range required {
		if !known[name] {
			unknown = append(unknown, fmt.Sprintf("%s (%s)", name, where))
			continue
		}
		if !populated[name] {
			missing = append(missing, fmt.Sprintf("%s (cmd/serve %s)", name, where))
		}
	}
	sort.Strings(missing)
	sort.Strings(unknown)

	if len(unknown) > 0 {
		t.Fatalf("INSTRUMENT BROKEN: cmd/serve sets ServerConfig fields this struct does not have: %s",
			strings.Join(unknown, ", "))
	}
	if len(missing) > 0 {
		t.Fatalf("THE BOOT TEST DOES NOT BOOT WHAT SHIPS.\n\n"+
			"cmd/serve populates %d ServerConfig fields. fullServerConfig leaves %d of them zero:\n  %s\n\n"+
			"Every one of those is a constructor branch that RUNS IN THE PRODUCT and does not run in "+
			"any test. That is exactly how Wave 52 shipped a server that could not start: WhisperConfig "+
			"was the one field cmd/serve set that no test ever passed, so the covered path and the "+
			"shipped path were different paths and the covered one worked.\n\n"+
			"Populate the field in fullServerConfig with a real value. Do not delete it from cmd/serve.",
			len(required), len(missing), strings.Join(missing, "\n  "))
	}

	t.Logf("boot config covers all %d fields cmd/serve populates (%d of %d ServerConfig fields set in total)",
		len(required), len(populated), ty.NumField())
}

// ---------------------------------------------------------------------------
// The boot
// ---------------------------------------------------------------------------

// TestServerBootsInProcessUnderAHardTimeout is the general instrument: it
// starts a real server on a real socket and requires it to answer.
//
// It is what a static reentrancy check cannot be. A constructor branch that
// dials a host that is not there, or takes a file lock another process holds,
// or reads a config off a network drive, hangs startup with no lock involved at
// all -- and nothing in this repo would notice until somebody installed the
// packaged build.
func TestServerBootsInProcessUnderAHardTimeout(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())
	// listen() otherwise binds a SECOND listener on the fixed port 8096. A
	// test does not get to take a fixed port.
	t.Setenv("RIGRUN_ROLLING_MEMORY_DISABLE", "1")

	cfg := fullServerConfig(t)

	// Port 0: the OS picks. Never 8787, and never a port another lane holds.
	gate, err := BindEarly(0, true)
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: could not bind an ephemeral port for the boot gate: %v", err)
	}
	t.Cleanup(func() {
		if srv := gate.Server(); srv != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = srv.Shutdown(ctx)
		}
	})

	// The same phase cmd/serve marks immediately before the call that
	// deadlocked, so a failure here reproduces the shipped log line verbatim.
	gate.Phase("building-routes", "wiring the API and its middleware")

	started := time.Now()
	built := make(chan *Server, 1)
	go func() {
		built <- NewServerWithConfig(gate.Port(), cfg)
	}()

	var srv *Server
	select {
	case srv = <-built:
	case <-time.After(bootConstructorBudget):
		t.Fatalf("THE SERVER DID NOT FINISH STARTING.\n\n"+
			"NewServerWithConfig has not returned after %s. Last BOOT_PHASE reached: %q (%s).\n\n"+
			"Live, this is a product that cannot start: the port stays bound and answering 503 with "+
			"this phase, /health never returns 200, and the desktop shows \"Starting the API\" forever "+
			"-- for every user, on every run, with no error and no log line.\n\n"+
			"The usual cause is a self-deadlock: the constructor holds s.mu across its whole body, so "+
			"anything it calls that takes s.mu blocks on it (Go mutexes are not reentrant). "+
			"TestNoFunctionCallsAMethodThatTakesALockItHolds finds that case statically and names the "+
			"call. If that test is green, the cause is a BRANCH THAT BLOCKS -- a dial, a file lock, a "+
			"slow config read -- which only this test can see.",
			bootConstructorBudget, gate.Snapshot().Phase, gate.Snapshot().Detail)
		return
	}
	constructed := time.Since(started)

	srv.AdoptBootGate(gate)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	})

	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Start() }()

	// Poll the gate's own socket exactly as the desktop does: 503 with a phase
	// while starting, then the real handler once Start promotes it.
	url := fmt.Sprintf("http://127.0.0.1:%d/health", gate.Port())
	client := &http.Client{Timeout: 3 * time.Second}
	deadline := time.Now().Add(bootServingBudget)
	var lastStatus int
	var lastErr error
	for time.Now().Before(deadline) {
		select {
		case err := <-serveErr:
			if err != nil && err != http.ErrServerClosed {
				t.Fatalf("THE SERVER REFUSED TO START: Start() returned %v after %s. "+
					"Last BOOT_PHASE: %q", err, time.Since(started), gate.Snapshot().Phase)
			}
		default:
		}

		resp, err := client.Get(url)
		if err != nil {
			lastErr = err
			time.Sleep(25 * time.Millisecond)
			continue
		}
		lastStatus = resp.StatusCode
		_ = resp.Body.Close()
		// 503 is the boot gate still answering. Anything else is the real
		// handler chain, which is what "started" means.
		if lastStatus != http.StatusServiceUnavailable {
			if lastStatus != http.StatusOK {
				t.Fatalf("the API is serving but /health answered %d, not 200. The server started; "+
					"something in the handler chain is broken.", lastStatus)
			}
			t.Logf("BOOTED: constructor %v, first 200 on /health at %v, port %d, phase %q",
				constructed, time.Since(started), gate.Port(), gate.Snapshot().Phase)
			return
		}
		time.Sleep(25 * time.Millisecond)
	}

	t.Fatalf("THE SERVER DID NOT FINISH STARTING.\n\n"+
		"The constructor returned in %v, but %s later /health is still answering %d and the boot "+
		"gate is still at BOOT_PHASE %q (%s). Last transport error: %v.\n\n"+
		"The socket is bound and the process is alive -- this is the shape a user sees as "+
		"\"Starting the API\" forever. Something between NewServerWithConfig and the handler "+
		"promotion in listen() is blocking: buildHandler, the indexer start, the orchestrator "+
		"stack restore, or a middleware constructor.",
		constructed, bootServingBudget, lastStatus, gate.Snapshot().Phase, gate.Snapshot().Detail, lastErr)
}
