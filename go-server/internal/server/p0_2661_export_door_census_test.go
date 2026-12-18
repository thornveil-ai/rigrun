// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// FINISH.md P0-2661 -- THE ENUMERATION INSIDE THE FIX WAS THE DEFECT.
//
// export_gate.go's header said "RigRun has three export entry points" and
// listed them. P0-86 / P0-102 / P0-111 then closed exactly those three, and
// the list was treated as proof that the job was done.
// handleExportArtifact was a fourth. It was registered in the same router,
// one line below the artifact CRUD block, and the enumeration never counted
// it -- so for as long as that comment was believed, a conversation marked
// SECRET answered 403 on /export and 200 on /artifacts/{aid}/export.
//
// This test is the enumeration, DERIVED. It reads the router's own
// registrations rather than a list a human maintains beside them, so a fifth
// door added tomorrow is a failing test on the day it is added rather than a
// comment that quietly becomes wrong. WAVES.md, wave 64: compute it, do not
// transcribe it beside the thing it is supposed to match.
//
// WHAT THIS INSTRUMENT CAN AND CANNOT SEE, stated because a gate that does not
// say so is the next thing that lies (WAVES.md rule 8):
//
//   * It proves a NAME. `allowExport` appearing in a handler body is not proof
//     that the handler refuses anything -- the BEHAVIOUR is proven by
//     TestP0_2661_ArtifactExportDoorConsultsTheStoredMarking and by the
//     per-route tests the other three doors carry. A source read is the right
//     instrument for THIS question because the question is genuinely "did
//     someone add a door and not wire it", which is a fact about the router
//     table, not about a response.
//   * It scans routes whose PATH contains "/export" and is conversation
//     scoped. It therefore does not see POST /api/v1/elite/dataset/export or
//     POST .../projects/{id}/export -- neither carries a conversation
//     marking -- and it does not see non-export doors that hand out
//     conversation-derived bytes (GET /v1/conversations/{id}/artifacts/{aid}
//     returns the content as JSON to the authenticated owner). Those are read
//     APIs, not file egress, and the marking question for them is open.
//   * It cannot see the renderer at all. artifactStore.ts drops
//     `classification` at the wire boundary by a documented choice, so the
//     desktop's own export button has no marking to consult. P0-2661 names
//     that and this test does not close it.

var exportRouteRe = regexp.MustCompile(
	`(?m)^\s*s\.(?:route|router\.HandleFunc)\(\"(?:GET|POST|PUT|PATCH|DELETE) ([^\"]*?/export[^\"]*)\",\s*s\.(handle\w+)\)`)

// goFuncBody returns the source of `func (s *Server) name(` from the package
// directory, or "" when it cannot be found.
func goFuncBody(t *testing.T, name string) string {
	t.Helper()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read package dir: %v", err)
	}
	marker := "func (s *Server) " + name + "("
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(".", e.Name()))
		if err != nil {
			t.Fatalf("read %s: %v", e.Name(), err)
		}
		text := strings.ReplaceAll(string(raw), "\r\n", "\n")
		i := strings.Index(text, marker)
		if i < 0 {
			continue
		}
		rest := text[i:]
		// A top-level func ends at the first line that is exactly "}".
		if end := strings.Index(rest, "\n}\n"); end >= 0 {
			return rest[:end]
		}
		return rest
	}
	return ""
}

func TestP0_2661_EveryRegisteredExportDoorConsultsTheGate(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("server.go")
	if err != nil {
		// Exit-2 shape: the gate could not check. Say so in those words rather
		// than reporting a clean it never measured.
		t.Fatalf("COULD NOT CHECK: server.go is unreadable (%v), so this census "+
			"measured nothing -- this is a defect in the test, not in the router", err)
	}

	matches := exportRouteRe.FindAllStringSubmatch(strings.ReplaceAll(string(raw), "\r\n", "\n"), -1)
	if len(matches) == 0 {
		t.Fatalf("COULD NOT CHECK: the route-registration pattern matched nothing in server.go. " +
			"Either the registration style changed or the regex is wrong; a zero-door census " +
			"is a broken instrument, never a clean result")
	}

	handlers := map[string][]string{}
	for _, m := range matches {
		path, handler := m[1], m[2]
		if !strings.Contains(path, "/conversations/") {
			// Not conversation-scoped, so no conversation marking applies.
			// Named in this test's header so the exclusion is auditable.
			continue
		}
		handlers[handler] = append(handlers[handler], path)
	}

	// The fourth door is the whole point of the row. Fewer than four distinct
	// conversation-scoped export handlers means the scan lost one.
	if len(handlers) < 4 {
		t.Fatalf("COULD NOT CHECK: found only %d conversation-scoped export handlers %v; "+
			"the router carried four when this test was written (handleExportConversation, "+
			"handleExportConversationV1, handleRecordClientExport, handleExportArtifact). "+
			"A shrinking census is an instrument failure until proven otherwise", len(handlers), handlers)
	}

	for handler, paths := range handlers {
		body := goFuncBody(t, handler)
		if body == "" {
			t.Errorf("COULD NOT CHECK %s (routes %v): no `func (s *Server) %s(` found in this package",
				handler, paths, handler)
			continue
		}
		if !strings.Contains(body, "allowExport") {
			t.Errorf("%s serves %v and never calls allowExport.\n"+
				"That is P0-2661 exactly: a door registered in the router that the "+
				"classification gate does not know about. Add the allowExport call, "+
				"and add a runtime test beside it -- this census proves the NAME only.",
				handler, paths)
		}
	}

	// Reports the DENOMINATOR, never a verdict: the failures above are the
	// verdict. A summary line that says "all consulting allowExport"
	// unconditionally is the shape WAVES.md files under "a gate that reports a
	// clean it never measured" -- it would print beside its own failure.
	names := make([]string, 0, len(handlers))
	for h := range handlers {
		names = append(names, h)
	}
	sort.Strings(names)
	t.Logf("census: %d conversation-scoped export doors examined: %s", len(handlers), strings.Join(names, ", "))
}
