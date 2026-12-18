// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-3060 -- A SECURITY SELF-ASSESSMENT MUST NOT CERTIFY AN ENDPOINT
// THAT DOES NOT EXIST
// ---------------------------------------------------------------------------
//
// P0-3060 closed the CLIENT half: the Dart client's getUserInfo() issued
// GET /v1/auth/me, a route no Go file registers, and the method was deleted.
// The row's second half was left standing -- internal/security/sectest.go's
// RBAC self-assessment listed that same non-existent path among the endpoints
// it certifies as user-accessible.
//
// Measured while closing it, THREE of the seven listed paths were ghosts, not
// one: /v1/auth/me, /v1/admin/users (no user-management route exists at all)
// and /v1/admin/audit (the real one is /v1/admin/security/audit).
//
// WHY THIS IS A TEST AND NOT A ONE-LINE EDIT. The two slices in sectest.go are
// plain string literals; nothing connects them to the mux. Correcting three
// strings leaves the next stale entry exactly as undetectable as these three
// were. WAVES.md: a defect class is closed by a rule a later author is told to
// run. This reads the slices out of sectest.go's own source and probes for a
// registration, so an endpoint renamed or retired in server.go fails HERE.
//
// WHAT THIS CANNOT SEE (checklist item 8 -- this is a source read, and the
// subject genuinely is a NAME in a Go slice):
//   - whether the route is actually admin-scoped or user-scoped. It proves the
//     path exists, never that the RBAC claim about it is true.
//   - a path registered only through a variable or a fmt.Sprintf. Every route
//     in this server is a literal today; if that changes this exits 2 rather
//     than reporting a false ghost.
//   - the rest of runAuthzTestsLocked, whose two loops cannot fire (see
//     FINISH.md P3-3300).
// ---------------------------------------------------------------------------

// rbacPathsFromSecTest returns the string literals of one named slice in
// internal/security/sectest.go. Exit-code-2 discipline: every failure is a
// COULD NOT CHECK, because an empty list makes the assertion vacuous.
func rbacPathsFromSecTest(t *testing.T, sliceName string) []string {
	t.Helper()
	p := filepath.Join(goServerRoot(t), "internal", "security", "sectest.go")
	blob, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading %s: %v", p, err)
	}
	src := string(blob)

	marker := sliceName + " := []string{"
	i := strings.Index(src, marker)
	if i < 0 {
		t.Fatalf("COULD NOT CHECK: %s has no %q. The RBAC self-assessment moved or was renamed; this test is measuring nothing.", p, marker)
	}
	rest := src[i+len(marker):]
	j := strings.Index(rest, "}")
	if j < 0 {
		t.Fatalf("COULD NOT CHECK: %s: %q is not closed", p, marker)
	}
	var out []string
	for _, line := range strings.Split(rest[:j], "\n") {
		line = strings.TrimSpace(line)
		line = strings.TrimSuffix(line, ",")
		if len(line) < 3 || line[0] != '"' || line[len(line)-1] != '"' {
			continue
		}
		out = append(out, line[1:len(line)-1])
	}
	if len(out) == 0 {
		t.Fatalf("COULD NOT CHECK: extracted zero paths from %s in %s", sliceName, p)
	}
	return out
}

func TestP03060RBACSelfAssessmentPathsAreRegistered(t *testing.T) {
	for _, sliceName := range []string{"adminOnlyPaths", "userAllowedPaths"} {
		paths := rbacPathsFromSecTest(t, sliceName)
		ghosts := patternsRegisteredNowhere(t, paths)
		if len(ghosts) > 0 {
			t.Errorf("internal/security/sectest.go %s certifies %d endpoint(s) no Go file in go-server registers: %v\n"+
				"A bare path in a Go slice is not a registration. Either the route was renamed and the "+
				"self-assessment was not told, or the assessment is claiming access control over something "+
				"that answers 404 to every caller.", sliceName, len(ghosts), ghosts)
		}
	}
}
