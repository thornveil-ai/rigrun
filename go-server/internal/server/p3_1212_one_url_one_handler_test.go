// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"testing"
)

// FINISH.md P3-1212 -- THE ROUTER-AWARE CHECK THE ROW SAYS IS MISSING.
//
// The row: `/v1/conversations/{id}` and `/api/v1/conversations/{id}` are
// DIFFERENT handlers with different fields over different stores, behind one
// documented URL. And the reason it had no gate, recorded in the row itself:
//
//	"Deliberately NOT gated by front-door:gate ... the Go routes are registered
//	 through a router table rather than literal HandleFunc calls, so prefix-only
//	 duplication is not mechanically visible to a source scan, and a gate that
//	 guessed would be the thirteenth vacuous one. Needs a router-aware check or
//	 a route manifest before it can be gated at all."
//
// This asks the REAL MUX which handler each spelling resolves to, and compares
// the two by function identity. `http.ServeMux.Handler(r)` performs the match
// and returns the handler WITHOUT invoking it, so the whole census costs a
// table lookup per route: it issues no request, spawns nothing, and touches no
// network.
//
// A source scan could not have done this. `s.route("GET /v1/x", h)` registers
// BOTH prefixes from one call site, so the AST sees one registration and two
// patterns; the pair that matters looks exactly the same in the source as the
// pair that does not. The MUX knows the difference, because one prefix pair
// holds one handler value and the other holds two.
//
// THE FIRST DRAFT ISSUED TWO LIVE REQUESTS PER ROUTE AND THAT WAS WRONG TWICE
// OVER, which is worth recording because the wrong version looked MORE
// rigorous:
//
//   - It took 261 s and pushed `go test ./internal/server/` past its 600 s
//     budget. A package that cannot finish inside its budget is
//     indistinguishable from a hung suite, so the next lane reads "the server
//     tests are broken" and bisects somebody else's work.
//   - It DROVE PROBE ENDPOINTS. `/v1/orchestrator/agentic-gate` budgets 90
//     seconds and reaches out; `/v1/models/local/*` asks Ollama. A census that
//     reaches the network to answer a question about a routing table is
//     measuring the wrong thing at a cost nobody agreed to.
//
// And the structural version is strictly BETTER rather than merely cheaper: it
// covers every METHOD instead of only GET, so the DELETE and POST twins the
// request-driven version admitted it could not see are now in the census.
//
// WHAT THIS DOES NOT CHECK, stated rather than discovered later:
//
//   - TWO REGISTRATIONS OF THE SAME FUNCTION. If somebody registers the same
//     handler at both prefixes by hand, this reports one handler -- which is
//     the truth: it is one implementation, however it got there.
//   - BEHAVIOUR. One handler that behaves differently depending on which
//     prefix it was reached through is invisible here. The request-driven
//     draft could see that and this cannot; the trade is stated rather than
//     hidden, and nothing measured suggests such a pair exists.
//   - ROUTES REGISTERED OUTSIDE `NewServer`. The subject is the mux this
//     Server built. A sub-service mounted only under some configurations is
//     absent from BOTH spellings and so is not counted as divergent -- an
//     under-count, which is the direction a ceiling survives.

// p31212DivergentCeiling is the number of prefix twins whose two spellings
// resolve to DIFFERENT handler functions, committed so it cannot grow.
//
// Every one of these is one resource with two implementations behind one URL
// shape. The owner ruling of 2026-09-21 is that `/v1` is retired once a mobile
// client release ships against `/api/v1`, and every retirement drops this
// number. Nothing may raise it: a new pair means somebody built a second
// implementation of a route that already existed.
//
// It is the GATE'S OWN READING and not a figure copied from a ledger row --
// [[P0-2840]]'s first ceilings file was wrong in three of four places for
// exactly that reason, because a grep and a gate do not count the same
// population.
// THE THIRTEEN, as the gate read them: the conversation family is five
// (GET/POST collection, GET/PATCH/DELETE item) plus fork and export, and the
// template family is six -- and the template pair is two STORES rather than
// two spellings ([[P3-1583]]), which is why it cannot be collapsed by deleting
// a route.
//
// AND THE COVERAGE CEILING, printed on every run and stated here because a
// number is not a gate if its subject is unstated: 67 of the 160 twins have no
// handler on EITHER spelling in a Server built by NewServer, because they
// belong to sub-services (authapi, connectors, fileapi, folders, projects,
// skillsapi, memoryprofile, imagegenapi) that this harness does not wire.
// Those 67 are REPORTED as UNROUTED and are not in this number. Wiring them is
// the way to raise the coverage, and doing so may well raise the ceiling with
// it -- which would be the gate learning, not the tree regressing.
const p31212DivergentCeiling = 13

// p31212PathValue fills a wildcard. Both spellings get the same value, and the
// mux matches on pattern shape rather than on the value, so it only has to be
// a single non-empty segment.
const p31212PathValue = "p31212"

// resolvedHandlerName asks the mux which handler serves one method+path and
// returns that function's fully-qualified name.
//
// runtime.FuncForPC over reflect.Value.Pointer() gives the CODE pointer, so two
// separately-taken method values of the same method compare equal and two
// different methods do not -- which is exactly the question. The matched
// pattern comes back beside it, because "resolved to a different pattern" and
// "resolved to a different function" are different findings and a reader
// should not have to guess which one fired.
func resolvedHandlerName(t *testing.T, mux *http.ServeMux, method, path string) (fn, pattern string) {
	t.Helper()
	req := httptest.NewRequest(method, path, nil)
	h, pattern := mux.Handler(req)
	if h == nil {
		return "<nil>", pattern
	}
	v := reflect.ValueOf(h)
	if v.Kind() != reflect.Func {
		// A wrapped handler (scope gate, MFA gate) is a struct or closure
		// value rather than a func. Its type plus its address still identify
		// it, and two prefixes mounted from ONE s.routeHandler call carry the
		// identical value, which is the property being tested.
		return fmt.Sprintf("%T@%p", h, h), pattern
	}
	pc := runtime.FuncForPC(v.Pointer())
	if pc == nil {
		return fmt.Sprintf("%T", h), pattern
	}
	return pc.Name(), pattern
}

func TestP31212APrefixTwinIsOneHandlerOrItIsCounted(t *testing.T) {
	t.Parallel()

	srv, store := newTestServerWithConvStore(t)
	convID := seedConversation(t, store, "p3-1212 probe conversation", "gemma3:4b")

	routes := registeredRoutes(t)

	var twins []string
	for pattern := range routes {
		method, path, ok := strings.Cut(pattern, " ")
		if !ok || !strings.HasPrefix(path, "/v1/") {
			continue
		}
		if _, paired := routes[method+" /api"+path]; paired {
			twins = append(twins, pattern)
		}
	}
	sort.Strings(twins)

	if len(twins) < 100 {
		t.Fatalf("only %d prefix-twins found; the inventory is broken and this gate would "+
			"pass vacuously", len(twins))
	}

	var divergent, unrouted []string
	for _, twin := range twins {
		method, path, _ := strings.Cut(twin, " ")

		concrete := strings.ReplaceAll(path, "{id}", convID)
		for _, wildcard := range []string{
			"{aid}", "{msgId}", "{name}", "{shareId}", "{docId}",
			"{username}", "{key}", "{jobId}", "{runId}", "{taskId}", "{index}",
		} {
			concrete = strings.ReplaceAll(concrete, wildcard, p31212PathValue)
		}
		if i := strings.Index(concrete, "{"); i >= 0 {
			// A wildcard spelling this gate does not know how to fill. NAMED
			// rather than silently skipped: a skip that reads as coverage is
			// the class this repository has filed a dozen times.
			t.Errorf("%s carries a wildcard this gate cannot fill (%s); it is being SKIPPED, "+
				"so nothing compares its two spellings. Add the wildcard to the substitution list.",
				twin, concrete[i:])
			continue
		}

		v1Fn, v1Pattern := resolvedHandlerName(t, srv.router, method, concrete)
		apiFn, apiPattern := resolvedHandlerName(t, srv.router, method, "/api"+concrete)

		// NEITHER SPELLING HAS AN IMPLEMENTATION IN THIS SERVER. Both resolve
		// inside net/http -- NotFound, or the 405 method-mismatch handler --
		// which happens when the route belongs to a sub-service NewServer does
		// not wire. That is not "two implementations of one route", so
		// counting it in the ceiling would put a number in this ratchet that
		// no /v1 retirement can ever remove.
		//
		// It is REPORTED rather than excused, because the two sides do not
		// even agree on which non-answer they give: /v1/memory/profile answers
		// 405 (the path matches DELETE /v1/memory/{id}) and
		// /api/v1/memory/profile answers 404. An asymmetry in a non-answer is
		// still an asymmetry, and it is filed separately.
		if strings.HasPrefix(v1Fn, "net/http.") && strings.HasPrefix(apiFn, "net/http.") {
			unrouted = append(unrouted, fmt.Sprintf("%s (/v1 -> %s, /api/v1 -> %s)",
				twin, v1Fn, apiFn))
			continue
		}

		if v1Fn != apiFn {
			divergent = append(divergent, fmt.Sprintf(
				"%s\n      /v1     -> %s  (pattern %q)\n      /api/v1 -> %s  (pattern %q)",
				twin, v1Fn, v1Pattern, apiFn, apiPattern))
		}
	}
	sort.Strings(divergent)
	sort.Strings(unrouted)

	t.Logf("P3-1212 CENSUS: %d prefix-twin(s) resolved through the real mux, %d resolve to "+
		"different handlers, %d have no handler on EITHER spelling in a Server built by "+
		"NewServer (reported, not counted -- see [[P3-3203]]).",
		len(twins), len(divergent), len(unrouted))
	for _, d := range divergent {
		t.Logf("  DIVERGENT  %s", d)
	}
	for _, u := range unrouted {
		t.Logf("  UNROUTED   %s", u)
	}

	if len(divergent) > p31212DivergentCeiling {
		t.Errorf("%d twin(s) resolve to different handlers on their two spellings; the ceiling "+
			"is %d.\n  %s\n\n"+
			"A prefix twin is supposed to be ONE handler mounted at two prefixes (s.route or "+
			"s.routeHandler). A pair that resolves to two functions is a SECOND IMPLEMENTATION "+
			"of a route that already existed -- one URL shape, two wire shapes, and a client "+
			"that cannot tell which it is talking to. Mount the existing handler at both "+
			"prefixes instead of writing a new one.",
			len(divergent), p31212DivergentCeiling, strings.Join(divergent, "\n  "))
	}
	if len(divergent) < p31212DivergentCeiling {
		t.Errorf("the divergent count has FALLEN to %d and the ceiling is still %d. Lower "+
			"p31212DivergentCeiling to %d in this file: a ceiling left above the measurement "+
			"stops being a ratchet, and the next second implementation would slot into the "+
			"slack without anybody hearing about it.",
			len(divergent), p31212DivergentCeiling, len(divergent))
	}
}
