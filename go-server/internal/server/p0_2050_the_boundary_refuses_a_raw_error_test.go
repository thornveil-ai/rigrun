// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// FINISH.md P0-2050 -- the response-body boundary refuses a raw error.
//
// [[P0-1645]] fixed three handlers by hand. [[P0-1654]] counted thirty more and
// said the real defect was that the class is a boundary rule nothing enforces.
// It is enforced now, by the type of writeError's third parameter, and these
// tests are what fails if somebody widens it back to string.
//
// WHAT THE MEASUREMENT ACTUALLY FOUND, and it corrects the row: the row's own
// grep, `writeError(.*err.Error()`, reports 30. Re-typing the parameter made
// the COMPILER enumerate the same class and it found 55 call sites, 34 of which
// put an error's text in the body. The four the grep could not see are the
// interesting ones:
//
//	codebase_handlers.go   the concatenation was split across two lines
//	consent_handlers.go    same
//	discovery_handlers.go  same
//	orchestrator_api.go    fmt.Sprintf("%s: %v", role, err) -- no `.Error()`
//	                       to grep for, and identical in effect
//
// A grep counts the spellings somebody thought of. The type counts the class.

// -- the transport half does not reach the body ------------------------------

func newServerForErrorBoundary(t *testing.T) *Server {
	t.Helper()
	return &Server{}
}

func decodeErrorBody(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var envelope struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("response body is not the error envelope: %v\nbody: %s", err, rec.Body.String())
	}
	return envelope.Error.Message
}

func TestWriteErrorFromKeepsTheDiagnosisAndDropsTheTransportError(t *testing.T) {
	s := newServerForErrorBoundary(t)

	// The exact shape from [[P0-1645]]: a curated diagnosis this repository
	// composed, wrapping a Winsock string nobody should read on a Models screen.
	diagnosis := "nothing is listening at http://127.0.0.1:1, and no ollama binary was " +
		"found on PATH or in the usual install locations -- Ollama does not appear to be installed"
	transport := `Get "http://127.0.0.1:1/api/tags": dial tcp: connectex: No connection ` +
		`could be made because the target machine actively refused it.`
	err := &llm.ClientError{Message: diagnosis, Cause: errors.New(transport)}

	// Establish the premise rather than assuming it: Error() really does carry
	// both halves, so a handler writing err.Error() really would ship the
	// second one.
	if !strings.Contains(err.Error(), transport) {
		t.Fatalf("premise broken: ClientError.Error() no longer carries the cause: %q", err.Error())
	}

	rec := httptest.NewRecorder()
	s.writeErrorFrom(rec, http.StatusBadGateway, "", err)

	got := decodeErrorBody(t, rec)
	if got != diagnosis {
		t.Errorf("body is not the curated half:\n got %q\nwant %q", got, diagnosis)
	}
	if strings.Contains(got, "connectex") || strings.Contains(got, "dial tcp") {
		t.Errorf("the transport error reached the response body: %q", got)
	}
	if rec.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusBadGateway)
	}
}

func TestWriteErrorFromPrefixesWithTheHandlersOwnContext(t *testing.T) {
	s := newServerForErrorBoundary(t)
	err := &llm.ClientError{
		Message: "Ollama does not appear to be installed",
		Cause:   errors.New("dial tcp 127.0.0.1:11434: connectex: refused"),
	}

	rec := httptest.NewRecorder()
	s.writeErrorFrom(rec, http.StatusServiceUnavailable, "codebase index unavailable", err)

	got := decodeErrorBody(t, rec)
	want := "codebase index unavailable: Ollama does not appear to be installed"
	if got != want {
		t.Errorf("\n got %q\nwant %q", got, want)
	}
	if strings.Contains(got, "connectex") {
		t.Errorf("the transport error reached the response body: %q", got)
	}
}

func TestWriteErrorFromDoesNotSwallowAnOrdinaryError(t *testing.T) {
	// An error that is NOT a ClientError has no curated half to prefer, and
	// hiding it would be the opposite defect -- [[P0-403]]'s, where a renderer
	// replaced 194 server explanations with eleven canned sentences.
	s := newServerForErrorBoundary(t)
	rec := httptest.NewRecorder()
	s.writeErrorFrom(rec, http.StatusBadRequest, "", errors.New("max_tokens must be a positive integer"))
	if got := decodeErrorBody(t, rec); got != "max_tokens must be a positive integer" {
		t.Errorf("an ordinary error's own sentence was lost: %q", got)
	}
}

func TestWriteErrorFromWithNoErrorSaysSoRatherThanAnsweringEmpty(t *testing.T) {
	s := newServerForErrorBoundary(t)
	rec := httptest.NewRecorder()
	s.writeErrorFrom(rec, http.StatusInternalServerError, "", nil)
	if got := decodeErrorBody(t, rec); got == "" {
		t.Error("a nil error produced an empty message; the caller's bug is now invisible to the user too")
	}
	if rec.Code != http.StatusInternalServerError {
		t.Errorf("status = %d", rec.Code)
	}
}

// -- the boundary itself -----------------------------------------------------

func TestTheErrorBoundaryRefusesAPlainString(t *testing.T) {
	// This is the test that fails if the parameter is widened back to string,
	// and it is deliberately a statement about the TYPE rather than about any
	// call site: thirty call sites can each be reverted, and a reviewer has to
	// notice. One signature cannot be reverted quietly.
	fn := reflect.TypeOf(httputil.WriteError)
	if fn.NumIn() != 3 {
		t.Fatalf("httputil.WriteError has %d parameters, want 3", fn.NumIn())
	}
	third := fn.In(2)
	if third == reflect.TypeOf("") {
		t.Fatal("httputil.WriteError takes a plain string again: " +
			"err.Error() and \"prefix: \"+err.Error() now compile at every handler, " +
			"which is the whole of P0-1654")
	}
	if third != reflect.TypeOf(httputil.ClientMessage("")) {
		t.Fatalf("third parameter is %v, want httputil.ClientMessage", third)
	}
	if third.Kind() != reflect.String {
		t.Fatalf("ClientMessage is no longer a string type: %v", third.Kind())
	}

	// ...and the same for the server's own delegate, which is the one handlers
	// actually call.
	method, ok := reflect.TypeOf(&Server{}).MethodByName("writeError")
	if ok {
		// Unexported methods are not reported by MethodByName; if that ever
		// changes, check it too rather than silently covering nothing.
		if method.Type.In(3) == reflect.TypeOf("") {
			t.Error("(*Server).writeError takes a plain string again")
		}
	}
}

func TestClientMessageAcceptsALiteralAndCarriesItVerbatim(t *testing.T) {
	// The other direction: the type must not have made ordinary handlers
	// harder to write. An untyped constant converts implicitly, and the bytes
	// are unchanged on the way out.
	rec := httptest.NewRecorder()
	httputil.WriteError(rec, http.StatusBadRequest, "max_tokens must be between 1 and 8192")
	if got := decodeErrorBody(t, rec); got != "max_tokens must be between 1 and 8192" {
		t.Errorf("literal message altered in transit: %q", got)
	}

	rec = httptest.NewRecorder()
	httputil.WriteError(rec, http.StatusNotFound, httputil.Messagef("no such build %q", "b-7"))
	if got := decodeErrorBody(t, rec); got != `no such build "b-7"` {
		t.Errorf("Messagef message altered in transit: %q", got)
	}
}

// -- the residue the type cannot reach ---------------------------------------

// FINISH.md P0-2051. `httputil.Curated(err.Error())` compiles, and it has to:
// some errors really are sentences for people, and a type cannot tell. So the
// escape hatches are scanned.
//
// This scan is only credible BECAUSE of the type. Before it, a scan of this
// kind had to cover 120 call sites written in any shape somebody chose, which
// is the grep that missed four. Now it has to cover two named functions.
//
// WHAT IT DOES NOT COVER, stated: an error stored in a variable first
// (`msg := err.Error()` then `Curated(msg)`) passes this scan. That is the
// residue of the residue, and the honest bound on the pair.

func TestNoRawErrorGoesThroughTheCuratedHatch(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("cannot read the package directory: %v", err)
	}

	var offences []string
	scanned := 0
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		body, rerr := os.ReadFile(filepath.Clean(name))
		if rerr != nil {
			t.Fatalf("cannot read %s: %v", name, rerr)
		}
		scanned++
		for i, line := range strings.Split(string(body), "\n") {
			for _, hit := range hatchOffences(line) {
				offences = append(offences, fmt.Sprintf("%s:%d %s -- %s", name, i+1, hit, strings.TrimSpace(line)))
			}
		}
	}

	if scanned < 50 {
		t.Fatalf("the scan read only %d files; it is not covering the package", scanned)
	}
	if len(offences) != 0 {
		t.Errorf("an error's text reaches a response body through the curation hatch:\n  %s",
			strings.Join(offences, "\n  "))
	}
}

// hatchOffences reports why line puts an error through Curated or Messagef.
//
// Kept as a function so the test below can falsify the SCANNER, not only the
// package. A gate that cannot be shown to fire is a gate that reports a clean
// it never measured.
//
// THE FIRST VERSION OF THIS SCANNER FIRED ON THE FIX. It read `line[idx:]` --
// everything after the hatch -- so
//
//	s.writeErrorFrom(w, 500, httputil.Messagef("indexing %s failed", idx.Root()), err)
//
// looked like Messagef formatting an error, when the `err` is the FOURTH
// argument to writeErrorFrom and is exactly where it belongs. Three correct
// lines were reported. The reflex is to exempt the sentence or raise a
// baseline; WAVES.md, wave 59, says fix the DISCRIMINATOR, so the argument list
// is now balanced rather than read to end-of-line, and all three shapes are in
// the mustPass arm below so the next reader can see which lines were judged
// correct and why.
func hatchArgs(line, hatch string) (string, bool) {
	idx := strings.Index(line, hatch)
	if idx < 0 {
		return "", false
	}
	rest := line[idx+len(hatch):]
	depth := 0
	inString := false
	var quote byte
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		if inString {
			if c == '\\' {
				i++
				continue
			}
			if c == quote {
				inString = false
			}
			continue
		}
		switch c {
		case '"', '`':
			inString = true
			quote = c
		case '(':
			depth++
		case ')':
			if depth == 0 {
				return rest[:i], true
			}
			depth--
		}
	}
	// Unbalanced on this line: the call is wrapped. Report what there is
	// rather than silently reading nothing -- an unterminated call that
	// happens to contain `.Error()` is still worth a look.
	return rest, true
}

func hatchOffences(line string) []string {
	var out []string
	for _, hatch := range []string{"httputil.Curated(", "httputil.Messagef("} {
		arg, ok := hatchArgs(line, hatch)
		if !ok {
			continue
		}
		if strings.Contains(arg, ".Error()") {
			out = append(out, hatch+" is handed an error's text")
		}
		// `%v` of an error is the spelling the [[P0-1654]] grep missed. Only
		// flag it when an operand is plainly an error value, so ordinary
		// formatting of a string or an int is untouched.
		if strings.Contains(arg, "%v") || strings.Contains(arg, "%s") || strings.Contains(arg, "%w") {
			for _, operand := range []string{", err", ", rerr", ", lerr", "(err", "(rerr", "(lerr"} {
				if strings.Contains(arg, operand) {
					out = append(out, hatch+" formats an error operand")
					break
				}
			}
		}
	}
	return out
}

func TestTheHatchScannerIsNotVacuous(t *testing.T) {
	// Run the scanner against lines it MUST reject and lines it must accept.
	// Two of this repository's gates have been caught reporting a clean they
	// never measured; this one says which lines it can see.
	mustFlag := []string{
		`	s.writeError(w, 500, httputil.Curated(err.Error()))`,
		`	s.writeError(w, 500, httputil.Messagef("listing models: %v", err))`,
		`	s.writeError(w, 400, httputil.Messagef("%s: %v", role, err))`,
		`	s.writeError(w, 500, httputil.Curated("x: "+rerr.Error()))`,
	}
	for _, line := range mustFlag {
		if got := hatchOffences(line); len(got) == 0 {
			t.Errorf("scanner missed a leak: %s", strings.TrimSpace(line))
		}
	}

	mustPass := []string{
		// The three shapes the first version of this scanner wrongly reported.
		// The trailing `err` is writeErrorFrom's own parameter, which is where
		// an error is SUPPOSED to go.
		`	s.writeErrorFrom(w, 500, httputil.Messagef("indexing %s failed", idx.Root()), err)`,
		`	s.writeErrorFrom(w, 503, httputil.Messagef("codebase index unavailable: indexing %s failed", idx.Root()), err)`,
		`	s.writeErrorFrom(w, 400, httputil.Messagef("%s", role), err)`,
		`	s.writeError(w, 404, httputil.Messagef("no such build %q", id))`,
		`	s.writeError(w, 409, httputil.Curated(probe.Reason))`,
		`	s.writeError(w, 400, httputil.Messagef("max_tokens must be between 1 and %d", MaxTokensLimit))`,
		`	s.writeErrorFrom(w, 502, "listing models", err)`,
		`	log.Printf("HANDLER_ERROR | cause=%q", err.Error())`,
	}
	for _, line := range mustPass {
		if got := hatchOffences(line); len(got) != 0 {
			t.Errorf("scanner fired on a correct line (%v): %s", got, strings.TrimSpace(line))
		}
	}
}
