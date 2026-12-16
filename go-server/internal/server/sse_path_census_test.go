// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// sse_path_census_test.go — P0-202.
//
// THE REASON THIS FILE EXISTS. Four streaming handlers had a heartbeat and a
// write-deadline rearm. A fifth — /v1/chat/completions, the one path every user
// hits on every message — had neither, and nobody noticed for as long as the
// mechanism has existed. One missing instance of a pattern that is present four
// times over is not an oversight in the fifth handler; it is an audit that was
// never run. So the audit is now a test.
//
// It does not grade handlers. It asserts that EVERY streaming response path in
// this package is CLASSIFIED — either it arms its write deadline, or it is
// listed below with the reason it does not. A new SSE handler that is neither
// fails this test and forces the author to decide, which is the whole point:
// the chat handler was never decided about.

package server

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// armedSSEHandlers stream and take themselves off the absolute
// http.Server.WriteTimeout by calling beginSSEStream.
var armedSSEHandlers = map[string]string{
	"handleStreamingCompletion": "POST /v1/chat/completions — the main chat stream (P0-202)",
	"handleResearchMode":        "POST /v1/chat/completions with research_mode (P0-202)",
	"initAgenticSSE":            "shared setup for both agentic streams",
	"handleOrchestratorRun":     "POST /v1/orchestrator/run",
	"handleStreamBuild":         "GET /v1/orchestrator/builds/{id}/stream",
	"handlePullModel":           "POST /v1/models/local/pull — a multi-gigabyte model pull (P0-212)",
}

// unarmedSSEHandlers stream WITHOUT arming a write deadline, and are therefore
// capped at the absolute serverWriteTimeout (300s) however healthy they are.
//
// Each entry is a KNOWN DEFECT with a stated consequence, not an exemption.
// P0-202 deliberately did not fix them: they are in other services with other
// owners, and a sweep that quietly patched nine handlers would have buried the
// one measured reproduction under eight unmeasured ones. Listing them here is
// what stops "we never looked" from being the explanation a second time.
//
// P0-212 EMPTIED THIS LIST, which is the outcome the list was built to make
// possible rather than to make comfortable:
//
//   - handlePullModel now arms and rearms, and has a heartbeat. It moved up to
//     armedSSEHandlers.
//   - streamResponse was deleted. It had zero callers in the tree, tests
//     included, and was the only SSE writer that set its own headers without
//     beginSSEStream — so it would have shipped the P0-202 defect intact the
//     moment anyone wired it up. The entry is gone because the function is.
//
// An empty map is not an invitation to delete the mechanism. The two tests
// below still run, and the next unclassified handler still fails the build.
var unarmedSSEHandlers = map[string]string{}

// TestEverySSEPathIsClassified is the census.
func TestEverySSEPathIsClassified(t *testing.T) {
	t.Parallel()

	found := sseHandlersInPackage(t, ".")
	if len(found) == 0 {
		// Loudly: a census that scanned nothing must fail, not pass.
		t.Fatal("no SSE handlers found — the scanner is broken, not the package")
	}

	var unclassified []string
	for _, fn := range found {
		_, armed := armedSSEHandlers[fn.name]
		_, unarmed := unarmedSSEHandlers[fn.name]
		switch {
		case armed && unarmed:
			t.Errorf("%s is listed both as armed and as unarmed", fn.name)
		case armed && !fn.callsBeginSSEStream:
			t.Errorf("%s is listed as arming its write deadline but does not call beginSSEStream.\n"+
				"  %s:%d\n"+
				"  Its stream now dies at the absolute WriteTimeout no matter how well it is going.",
				fn.name, fn.file, fn.line)
		case unarmed && fn.callsBeginSSEStream:
			t.Errorf("%s now calls beginSSEStream — move it from unarmedSSEHandlers to "+
				"armedSSEHandlers.\n  %s:%d", fn.name, fn.file, fn.line)
		case !armed && !unarmed:
			unclassified = append(unclassified, fn.name+"  ("+fn.file+":"+itoa(fn.line)+")")
		}
	}

	if len(unclassified) > 0 {
		sort.Strings(unclassified)
		t.Errorf("%d streaming handler(s) are in neither list:\n  %s\n\n"+
			"Decide, do not skip. Either call beginSSEStream so the stream outlives the\n"+
			"absolute %v WriteTimeout, or add it to unarmedSSEHandlers with the consequence\n"+
			"spelled out. This test exists because /v1/chat/completions sat unclassified\n"+
			"for the entire life of the deadline mechanism (P0-202).",
			len(unclassified), strings.Join(unclassified, "\n  "), serverWriteTimeout)
	}
}

// TestCensusListsOnlyHandlersThatExist keeps the two lists from rotting into a
// record of handlers that were renamed or deleted — a census naming functions
// that are gone reads as coverage and is the opposite.
func TestCensusListsOnlyHandlersThatExist(t *testing.T) {
	t.Parallel()

	found := sseHandlersInPackage(t, ".")
	present := make(map[string]bool, len(found))
	for _, fn := range found {
		present[fn.name] = true
	}

	for _, list := range []struct {
		name    string
		entries map[string]string
	}{
		{"armedSSEHandlers", armedSSEHandlers},
		{"unarmedSSEHandlers", unarmedSSEHandlers},
	} {
		for name := range list.entries {
			if !present[name] {
				t.Errorf("%s names %q, which is no longer a streaming handler in this package",
					list.name, name)
			}
		}
	}
}

// blankComments returns src with every comment's bytes replaced by spaces,
// offsets preserved.
//
// ---------------------------------------------------------------------------
// FOUND 2026-09-14 BY THE CENSUS FLAGGING A FUNCTION THAT OPENS NO STREAM.
//
// Both scanners below slice a function's body out of the RAW SOURCE and match
// substrings against it. Raw source includes comments, so a paragraph that
// MENTIONS the mechanism was indistinguishable from code that USES it. It went
// unnoticed because no comment in this package had yet quoted the two needles.
//
// The trigger was a comment in vision_policy.go explaining, for P0-321, that
// "sw.WriteHeaders() is 188 lines BELOW the call to this helper". That made
// refuseImagesModelCannotSee -- which writes a 400 and returns, and opens no
// stream at all -- look like an unclassified SSE handler, and the census
// demanded it be armed or excused. Either answer would have been a lie about
// the code recorded in a list whose whole purpose is that it is not.
//
// This is P3-488's finding in a second instrument: the data-dir regex it
// replaced scored "1 of 5 real offenders, plus 1 match that is a COMMENT".
// Same shape, different gate, and this one had been trusted for two waves.
//
// The fix NAMES THE SYNTAX, per P0-296: comments are found by the parser, not
// guessed at by a prefix match, so //, /* */, a comment inside a string
// literal, and a needle inside a comment inside a function are all handled by
// the same rule. Spaces rather than deletion keeps every byte offset valid, so
// the body slices below are unchanged.
// ---------------------------------------------------------------------------
func blankComments(fset *token.FileSet, file *ast.File, src []byte) []byte {
	out := append([]byte(nil), src...)
	for _, group := range file.Comments {
		for _, c := range group.List {
			start := fset.Position(c.Pos()).Offset
			end := fset.Position(c.End()).Offset
			for i := start; i < end && i < len(out); i++ {
				if out[i] != '\n' {
					out[i] = ' '
				}
			}
		}
	}
	return out
}

// sseHandler is one streaming response path found by scanning the source.
type sseHandler struct {
	name                string
	file                string
	line                int
	callsBeginSSEStream bool
}

// sseHandlersInPackage parses every non-test .go file in dir and returns the
// functions that open a streaming response.
//
// Source scanning rather than a registry: a handler that forgets to register
// itself in a list is precisely the failure being guarded against, so the list
// has to be derived from the code instead of maintained beside it.
func sseHandlersInPackage(t *testing.T, dir string) []sseHandler {
	t.Helper()

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("reading %s: %v", dir, err)
	}

	fset := token.NewFileSet()
	var out []sseHandler

	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		path := filepath.Join(dir, e.Name())
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			t.Fatalf("reading %s: %v", path, readErr)
		}
		file, parseErr := parser.ParseFile(fset, path, src, parser.ParseComments)
		if parseErr != nil {
			t.Fatalf("parsing %s: %v", path, parseErr)
		}
		// Match CODE, not prose. See blankComments.
		src = blankComments(fset, file, src)

		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			start := fset.Position(fn.Body.Pos()).Offset
			end := fset.Position(fn.Body.End()).Offset
			body := string(src[start:end])

			// A function opens a stream if it declares the SSE content type
			// itself, or delegates that to SSEWriter.WriteHeaders.
			opensStream := strings.Contains(body, `"text/event-stream"`) ||
				strings.Contains(body, ".WriteHeaders()")
			if !opensStream {
				continue
			}
			// Two spellings of ONE mechanism. Handlers in this package call
			// the unexported beginSSEStream; handlers in the sibling service
			// packages call streaming.BeginStream, which is what
			// beginSSEStream itself now delegates to. Recognising only the
			// local spelling is what let sandboxapi and imagegenapi sit
			// outside this census entirely (P0-212).
			out = append(out, sseHandler{
				name: fn.Name.Name,
				file: e.Name(),
				line: fset.Position(fn.Pos()).Line,
				callsBeginSSEStream: strings.Contains(body, "beginSSEStream(") ||
					strings.Contains(body, "streaming.BeginStream("),
			})
		}
	}
	return out
}

// sseWritersWithoutRearm are functions that write SSE frames to the response
// but never roll the write deadline forward.
//
// A handler calling beginSSEStream is only half the mechanism: it ARMS a
// SSEWriteWindow-long window, and something has to keep pushing that window
// out or the stream dies sooner than it would have with no deadline control at
// all. That is not hypothetical — it is what the chat handler did through
// emitArtifactEvent before P0-202: one artifact event armed a 90-second window
// and nothing rearmed it.
//
// So every SSE writer must either rearm, or be listed here with what it costs.
//
// Empty as of P0-212: handlePullModel's only entry was removed when its
// progress frames started rearming. See the note on unarmedSSEHandlers.
var sseWritersWithoutRearm = map[string]string{}

// TestEverySSEWriterRearmsTheDeadline is the other half of the census.
func TestEverySSEWriterRearmsTheDeadline(t *testing.T) {
	t.Parallel()

	writers := sseWritersInPackage(t, ".")
	if len(writers) == 0 {
		t.Fatal("no SSE writers found — the scanner is broken, not the package")
	}

	var offenders []string
	for _, fn := range writers {
		if fn.rearms {
			if _, listed := sseWritersWithoutRearm[fn.name]; listed {
				t.Errorf("%s now rearms the write deadline — remove it from sseWritersWithoutRearm.\n  %s:%d",
					fn.name, fn.file, fn.line)
			}
			continue
		}
		if _, listed := sseWritersWithoutRearm[fn.name]; listed {
			continue
		}
		offenders = append(offenders, fn.name+"  ("+fn.file+":"+itoa(fn.line)+")")
	}

	if len(offenders) > 0 {
		sort.Strings(offenders)
		t.Errorf("%d function(s) write SSE frames without calling extendSSEDeadline:\n  %s\n\n"+
			"Add the call, or list it in sseWritersWithoutRearm with the consequence. A stream\n"+
			"whose handler arms a %v window and then stops rearming it dies SOONER than one\n"+
			"that never touched the deadline at all (P0-202).",
			len(offenders), strings.Join(offenders, "\n  "), SSEWriteWindow)
	}
}

// sseWriter is one function that writes SSE frames.
type sseWriter struct {
	name   string
	file   string
	line   int
	rearms bool
}

func sseWritersInPackage(t *testing.T, dir string) []sseWriter {
	t.Helper()

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("reading %s: %v", dir, err)
	}

	fset := token.NewFileSet()
	var out []sseWriter

	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		path := filepath.Join(dir, e.Name())
		src, readErr := os.ReadFile(path)
		if readErr != nil {
			t.Fatalf("reading %s: %v", path, readErr)
		}
		file, parseErr := parser.ParseFile(fset, path, src, parser.ParseComments)
		if parseErr != nil {
			t.Fatalf("parsing %s: %v", path, parseErr)
		}
		// Match CODE, not prose. See blankComments.
		src = blankComments(fset, file, src)

		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			start := fset.Position(fn.Body.Pos()).Offset
			end := fset.Position(fn.Body.End()).Offset
			body := string(src[start:end])

			// A raw SSE frame written straight at the ResponseWriter. Writes
			// that go through streaming.SSEWriter are excluded on purpose:
			// that type lives in another package with no access to
			// extendSSEDeadline, so its CALLERS carry the obligation.
			writesFrame := (strings.Contains(body, `fmt.Fprintf(w, "event: `) ||
				strings.Contains(body, `fmt.Fprint(w, "event: `) ||
				strings.Contains(body, `fmt.Fprintf(w, "data: `) ||
				strings.Contains(body, `fmt.Fprint(w, "data: `))
			if !writesFrame {
				continue
			}
			// Three spellings all end at extendSSEDeadline: the direct call,
			// sendStreamChunk (which rearms on every chunk), and beginSSEStream
			// for a function that arms and then writes immediately. Counting only
			// the direct call would flag three correct functions, and a census
			// that allowlists correct code is the rubber stamp this file was
			// written to avoid.
			rearms := strings.Contains(body, "extendSSEDeadline(w)") ||
				strings.Contains(body, "streaming.ExtendWriteDeadline(w)") ||
				strings.Contains(body, "sendStreamChunk(") ||
				strings.Contains(body, "beginSSEStream(") ||
				strings.Contains(body, "streaming.BeginStream(")

			out = append(out, sseWriter{
				name:   fn.Name.Name,
				file:   e.Name(),
				line:   fset.Position(fn.Pos()).Line,
				rearms: rearms,
			})
		}
	}
	return out
}

// TestTheSSECensusDoesNotMatchComments points an adversarial fixture at the
// scanner itself, which is the method P3-488 established: a purpose-built
// fixture with several spellings of the same defect, measured against the
// instrument nobody suspected.
//
// Every function below MENTIONS a needle in a comment and USES none of them.
// A scanner that reads raw source classifies all four as streaming handlers.
func TestTheSSECensusDoesNotMatchComments(t *testing.T) {
	t.Parallel()

	const fixture = `package fixture

// notAHandlerLineComment writes a 400 and returns.
func notAHandlerLineComment() {
	// the streaming path sets "text/event-stream" further down
	_ = 1
}

func notAHandlerInlineComment() {
	_ = 1 // sw.WriteHeaders() happens 188 lines below the gate
}

func notAHandlerBlockComment() {
	/*
	   This one is INSIDE the body on purpose: the writer scanner slices a
	   function body, so a package-level comment is outside its reach and
	   would prove nothing. It describes fmt.Fprintf(w, "event: x") and
	   emits none.
	*/
	_ = 1
}

func notAHandlerNestedNeedle() {
	// beginSSEStream(w, "chat") is what the OTHER handler calls
	// and it writes "text/event-stream" itself
	_ = 1
}

// realHandler is the control: it does the thing rather than describing it.
func realHandler(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/event-stream")
	beginSSEStream(w, "fixture")
}
`

	dir := t.TempDir()
	path := filepath.Join(dir, "fixture.go")
	if err := os.WriteFile(path, []byte(fixture), 0o644); err != nil {
		t.Fatalf("COULD NOT CHECK: writing the fixture: %v", err)
	}

	found := sseHandlersInPackage(t, dir)
	names := make([]string, 0, len(found))
	for _, f := range found {
		names = append(names, f.name)
	}
	sort.Strings(names)

	if len(found) != 1 || names[0] != "realHandler" {
		t.Errorf("the census found %v in the adversarial fixture, want exactly [realHandler].\n"+
			"Four of those five functions only MENTION the mechanism in a comment. A scanner "+
			"that cannot tell prose from code demands that a 400-and-return helper be "+
			"classified as a stream, and whichever list it lands in is false.", names)
	}
	if len(found) == 1 && !found[0].callsBeginSSEStream {
		t.Errorf("the control handler's real beginSSEStream call was not seen; blanking comments " +
			"has eaten code as well as prose")
	}

	// And the writer scanner, which has the same body-slicing bug and the same fix.
	writers := sseWritersInPackage(t, dir)
	if len(writers) != 0 {
		wn := make([]string, 0, len(writers))
		for _, wtr := range writers {
			wn = append(wn, wtr.name)
		}
		t.Errorf("the SSE WRITER census found %v in a fixture where no function writes a frame; "+
			"only the block comment mentions fmt.Fprintf(w, \"event: ...\")", wn)
	}
}
