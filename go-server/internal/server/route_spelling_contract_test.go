// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// FINISH.md P0-259 -- NOTHING ENFORCED THAT A NEW ROUTE GOT BOTH SPELLINGS.
//
// Server.routeHandler (server.go) mounts an /api/v1 alias for every `s.route`
// registration. `s.router.HandleFunc` and a bare `mux.HandleFunc` do not, and
// that is how /api/v1/audio/transcribe and /api/v1/files/{id}/text 404'd: the
// desktop's apiFetch defaults to the /api/v1 base, so a route mounted only at
// /v1 is invisible to a default client call. The four live 404s were fixed;
// the mechanism that lets the next one in was not.
//
// This is not "ban HandleFunc". Some routes legitimately want one spelling:
// /v1/chat/completions is OpenAI-wire-compatible and an /api/v1 twin would be
// meaningless there, and fileapi and folders each hand-register their own
// aliases, differently. So the rule is the one the row asks for: MAKE THE
// CHOICE EXPLICIT AND CHECKABLE. A route that gets one spelling says so, in a
// file, on purpose -- and the file cannot rot, because a declaration that no
// longer matches a registration fails too.
//
// It reuses openapi_contract_test.go's AST routeScanner via registeredRoutes.
// There is ONE route extractor in this repo (P0-228's lesson) and this does not
// add a second.
//
// FIRST-OUTPUT AUDIT, as WAVES.md requires of a newly un-blinded gate. Measured
// before a single line of the declaration file was written: 395 registered
// patterns, 266 with both spellings, 61 mounted only at /v1, 52 only at
// /api/v1, 16 outside the versioned scheme entirely (/health, /metrics,
// /share/{shareId}, ANY /favicon.ico and friends). Three things came out of
// auditing that first output rather than filing it:
//
//   - The two directions are NOT symmetric. apiFetch's default base is
//     /api/v1, so an /api/v1-only route is reachable by a default client call
//     and a /v1-only route is not. Only the second is a latent 404. Both are
//     still declared, because a deliberate choice is the point, but the error
//     text says which is which.
//   - The 16 unversioned routes are not in the contract at all, and treating
//     them as violations would have produced 16 false positives on the first
//     run.
//   - Four "pairs" are not aliases. GET/PUT/DELETE
//     /v1/conversations/{id}/messages/{msg_id} and
//     /api/v1/conversations/{id}/messages/{msgId} differ in their wildcard NAME
//     and point at DIFFERENT handlers (handleGetMessage vs
//     handleChatGetMessage, and so on). They read as a spelling problem and are
//     a duplicate-implementation problem; see the note in the declaration file.
//     Converting them to s.route would not fix them, it would panic
//     ServeMux at start-up on conflicting patterns.

// singleSpellingFile lists every route deliberately mounted at one prefix.
const singleSpellingFile = "route-single-spelling.txt"

// clientDefaultPrefix is the base apiFetch uses when a call site names none.
// client_route_contract_test.go holds the same constant for the client side of
// the contract; this file needs it to say WHY one direction is worse.
const clientDefaultPrefix = "/api/v1"

// spellingTwin returns the other spelling of a versioned route, and false for a
// route outside the /v1 <-> /api/v1 scheme.
func spellingTwin(op string) (twin string, versioned bool) {
	fields := strings.Fields(op)
	if len(fields) != 2 {
		return "", false
	}
	method, path := fields[0], fields[1]
	switch {
	case strings.HasPrefix(path, clientDefaultPrefix+"/"):
		return method + " /v1/" + strings.TrimPrefix(path, clientDefaultPrefix+"/"), true
	case strings.HasPrefix(path, "/v1/"):
		return method + " " + clientDefaultPrefix + "/" + strings.TrimPrefix(path, "/v1/"), true
	}
	return "", false
}

// singleSpelledRoutes returns every versioned route registered at exactly one
// prefix, mapped to the file that registers it.
func singleSpelledRoutes(t *testing.T) map[string]string {
	t.Helper()

	registered := registeredRoutes(t)
	out := map[string]string{}
	for op, file := range registered {
		twin, versioned := spellingTwin(op)
		if !versioned {
			continue
		}
		if _, ok := registered[twin]; !ok {
			out[op] = file
		}
	}
	return out
}

// readDeclaredSingleSpellings parses the declaration file. A read failure is
// exit code 2 territory -- the gate could not check -- and says so.
func readDeclaredSingleSpellings(t *testing.T) map[string]bool {
	t.Helper()

	path := filepath.Join(goServerRoot(t), singleSpellingFile)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading %s: %v. This gate has no verdict without its "+
			"declaration file -- do not read this as a pass.", singleSpellingFile, err)
	}
	declared := map[string]bool{}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		declared[line] = true
	}
	if len(declared) == 0 {
		t.Fatalf("COULD NOT CHECK: %s parsed to zero declarations. Either the file was emptied "+
			"or the parse is wrong; both make every assertion below vacuous.", singleSpellingFile)
	}
	return declared
}

// TestEveryRouteGetsBothSpellingsOrIsDeclaredSingle is P0-259's enforcement.
//
// Registering through s.route mounts both spellings automatically. Registering
// through s.router.HandleFunc or a bare mux.HandleFunc mounts one, and that is
// allowed -- but it has to be written down, so the single-spelled surface is a
// set somebody chose rather than one that drifted.
func TestEveryRouteGetsBothSpellingsOrIsDeclaredSingle(t *testing.T) {
	t.Parallel()

	single := singleSpelledRoutes(t)
	declared := readDeclaredSingleSpellings(t)

	var undeclaredUnreachable, undeclaredOther, stale []string

	for op, file := range single {
		if declared[op] {
			continue
		}
		entry := fmt.Sprintf("%-64s  registered in %s", op, file)
		if strings.HasPrefix(strings.Fields(op)[1], "/v1/") {
			undeclaredUnreachable = append(undeclaredUnreachable, entry)
		} else {
			undeclaredOther = append(undeclaredOther, entry)
		}
	}
	for op := range declared {
		if _, ok := single[op]; !ok {
			stale = append(stale, op)
		}
	}
	sort.Strings(undeclaredUnreachable)
	sort.Strings(undeclaredOther)
	sort.Strings(stale)

	if len(undeclaredUnreachable) > 0 {
		t.Errorf("%d route(s) are mounted ONLY at /v1, and nothing says that was deliberate:\n  %s\n\n"+
			"This is the P0-259 defect in its live form. apiFetch's default base is %q, so a "+
			"route mounted only at /v1 cannot be reached by a client call that does not override "+
			"the base -- which is exactly how /api/v1/audio/transcribe and /api/v1/files/{id}/text "+
			"404'd while looking registered.\n\n"+
			"Two ways to fix, and pick the one that is true:\n"+
			"  - Register it with s.route / s.routeHandler instead of s.router.HandleFunc. That "+
			"mounts both spellings and this test stops mentioning it.\n"+
			"  - If one spelling is genuinely wanted (an OpenAI-wire-compatible path, say), add "+
			"the line verbatim to %s with a comment saying why.",
			len(undeclaredUnreachable), strings.Join(undeclaredUnreachable, "\n  "),
			clientDefaultPrefix, singleSpellingFile)
	}

	if len(undeclaredOther) > 0 {
		t.Errorf("%d route(s) are mounted ONLY at %s, and nothing says that was deliberate:\n  %s\n\n"+
			"This direction is the less dangerous one -- the client's default base reaches these -- "+
			"but it is still a choice, and an undeclared choice is indistinguishable from an "+
			"oversight. Either register through s.route so both spellings exist, or declare it in %s.",
			len(undeclaredOther), clientDefaultPrefix, strings.Join(undeclaredOther, "\n  "),
			singleSpellingFile)
	}

	if len(stale) > 0 {
		t.Errorf("%s declares %d route(s) that are no longer single-spelled (or no longer exist):\n  %s\n\n"+
			"Remove them. A declaration file that keeps entries after the reason for them is gone "+
			"stops being a record of decisions and becomes a place where the next real one hides.",
			singleSpellingFile, len(stale), strings.Join(stale, "\n  "))
	}
}

// TestTheAliasMechanismStillMountsBothSpellings pins this gate's premise the way
// P3-361 does: by reading the source it depends on.
//
// Everything above assumes s.route mounts an /api/v1 twin. If that aliasing is
// ever removed or narrowed, 266 routes silently become single-spelled, the
// declaration file becomes 266 entries out of date, and the test above would
// report them as new violations -- true, but for a reason nobody would guess
// from the message. This says it directly instead.
func TestTheAliasMechanismStillMountsBothSpellings(t *testing.T) {
	t.Parallel()

	path := filepath.Join(goServerRoot(t), routeHelperFile)
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading %s: %v", routeHelperFile, err)
	}

	const aliasing = `if i := strings.Index(pattern, " /v1/"); i >= 0 {`
	if !strings.Contains(string(src), aliasing) {
		t.Fatalf("%s no longer contains the alias line %q inside routeHandler.\n\n"+
			"That line is what makes s.route mount BOTH /v1 and /api/v1, and it is the premise of "+
			"route_spelling_contract_test.go, of routeScanner.record's synthesised twin in "+
			"openapi_contract_test.go, and of every client call that relies on the default "+
			"apiFetch base. If the mechanism changed on purpose, change those three together.",
			routeHelperFile, aliasing)
	}

	// Non-vacuity: prove the scanner actually sees aliased routes, so a broken
	// synthesiser cannot make the check above pass while the inventory is wrong.
	registered := registeredRoutes(t)
	aliased := 0
	for op := range registered {
		twin, versioned := spellingTwin(op)
		if versioned && registered[twin] != "" {
			aliased++
		}
	}
	if aliased < 100 {
		t.Fatalf("COULD NOT CHECK: only %d route(s) resolve to both spellings. The alias line is "+
			"present but the inventory does not reflect it, so routeScanner is what is broken.",
			aliased)
	}
	t.Logf("%d of %d registered patterns resolve to both spellings", aliased, len(registered))
}

// TestSingleSpelledRoutesAreAMinority is the drift alarm, not a correctness
// gate. The declaration file makes a new single-spelled route a deliberate act;
// this makes a GROWING pile of them visible before it is normal.
//
// The bound is loose on purpose. It exists so that a wave which quietly doubles
// the single-spelled surface has to say so, not so that adding one route is a
// fight.
func TestSingleSpelledRoutesAreAMinority(t *testing.T) {
	t.Parallel()

	registered := registeredRoutes(t)
	single := singleSpelledRoutes(t)

	versioned := 0
	for op := range registered {
		if _, ok := spellingTwin(op); ok {
			versioned++
		}
	}
	if versioned == 0 {
		t.Fatal("COULD NOT CHECK: no versioned routes found at all")
	}

	const limit = 150
	t.Logf("%d of %d versioned routes are mounted at one prefix only (%d registered patterns total)",
		len(single), versioned, len(registered))

	if len(single) > limit {
		t.Errorf("%d versioned routes are single-spelled, past the %d the tree carried when P0-259 "+
			"was closed.\n\n"+
			"Each one is declared, so none of them is an accident -- but the declaration file is "+
			"meant to record exceptions, and an exception set that keeps growing is the rule wearing "+
			"a different name. Before raising this number, check whether the new entries wanted "+
			"s.route and got s.router.HandleFunc by habit.",
			len(single), limit)
	}
}
